/**
 * 备料「成员与权限」— THE HOST'S NARROW PORT for the stock-prep application's own roles (ADR
 * adr-stock-prep-project-sheets-20261008 §11.4–§11.6, slice S5b, register R-39).
 *
 * ═══════════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS FILE CAN WRITE, AND NOTHING ELSE
 * ═══════════════════════════════════════════════════════════════════════════════════════════════
 * The platform's role editor (`routes/roles.ts`) needs `roles:write`, which a `stock-prep` delegated
 * admin does not hold (§11.1). This port is the ONE place such an admin may author a role, and it is
 * narrow by construction, after the `services/stock-preparation-field-permissions.ts` precedent:
 *
 *   * ROLE IDS ARE SERVER-GENERATED: `stock-prep_c_<8 hex>`. A request never names the id of a role
 *     it creates; an update names an id that must pass, in this order and each with its own code,
 *     (a) the `stock-prep` namespace, (b) NOT ending in `_admin` (§11.2 trap 3: a `_admin` suffix
 *     makes the holder a delegated admin of a derived namespace), (c) NOT one of the four built-in
 *     ids (they are read-only here — S5a seeds them), (d) the custom-role shape. The generated id is
 *     run through the same four checks before it is written.
 *   * THREE INVARIANTS (ADR §11.4), each with a "remove it and a test goes red" witness in
 *     tests/unit/stock-preparation-members.test.ts:
 *       1. GRANTED ⊆ GRANTOR. The codes are a subset of the selectable `stock-prep:*` codes AND of
 *          the grantor's CURRENT effective codes (the ladder, read fresh); the project sheets are a
 *          subset of the sheets the grantor can WRITE (full record write on the sheet, decided by the
 *          grid's own capability resolver — the G1 grant hands out `spreadsheet:write`, so read is not
 *          enough; tightening, fix round 1).
 *       2. NO PLATFORM CODE, EVER. Any code outside `stock-prep:*` in the request is a 400 before any
 *          IO — `multitable:*`, `workflow:*`, `roles:*`, `integration:*`, `*:*` included. The
 *          selectable list is written here, not read from anywhere. A role that ALREADY carries a code
 *          outside the selectable list (someone with `roles:write` put it there on the platform role
 *          editor) is LOCKED here: never appointable or editable on the page, and every write of this
 *          port refuses it with 409 STOCK_PREP_CUSTOM_ROLE_HAS_PLATFORM_CODES — otherwise the page (and
 *          its appoint control) would hand those platform codes out.
 *       3. EVERY CHANGE IS AUDITED in the admin-users.ts delegation shape (`actorId`, `actorType:
 *          'user'`, `action`, `resourceType`, `resourceId`, `meta.{adminUserId, delegated,
 *          delegableNamespaces}`) — create, update (a rename too) and each project-sheet grant here;
 *          appoint, revoke and admission stay on the EXISTING delegation routes, which already audit.
 *          Best-effort, like every `auditLog` caller: a failed audit write is counted and logged, it
 *          does not undo the change.
 *   * `stock-prep:admin` IS NOT SELECTABLE for a custom role. A custom role carrying it would hand
 *     its members the workbench-admin tier — a second 主管理员 by code, which §11.7's last bullet
 *     keeps off the page. This is a TIGHTENING of the ADR's "the four codes" (owner may relax it).
 *   * NO CROSS-SCOPE EFFECT (tightening): a delegated admin may change a custom role's codes or add
 *     project sheets to it only while EVERY current member is inside their delegated scope — a role's
 *     grants reach all of its members, and the delegation routes would not let this admin appoint the
 *     others. A platform admin is unbounded, as on the delegation routes. A rename is not refused.
 *   * AT MOST 100 CUSTOM ROLES (tightening).
 *   * DECIDED UNDER A LOCK ON THE ROLE BEING WRITTEN — AND ONLY THAT ROLE (owner ruling 2026-10-10,
 *     「(a) 只锁被写的那个角色」; it replaced fix round 1's platform-wide `LOCK TABLE user_roles IN SHARE
 *     MODE`). Every write re-runs its decisive checks INSIDE its transaction, ON THAT TRANSACTION'S OWN
 *     CONNECTION (the decision issues no statement on a second pool connection; a SHEET GRANT does use
 *     more pool connections while its locks are held — each G1 call's own transaction, the plugin's
 *     ownership hooks and its audit row — see PROJECT SHEETS below), after taking — each of THIS
 *     PORT'S OWN waits bounded by `lock_timeout` (409 STOCK_PREP_MEMBERS_BUSY on expiry) — the locks of
 *     STOCK_PREP_MEMBERS_* lock SQL below, in the SAME order as the delegation route and
 *     rbac/role-assignment.ts (the role row first, then everything else): an update or a sheet grant
 *     takes the custom role's row `FOR UPDATE` (an appointment to that role through the delegated arm
 *     takes it `FOR SHARE` and so waits, then reads the committed codes); a create takes the
 *     per-namespace advisory lock instead (the role does not exist yet, and the 100 cap is a count no
 *     row lock can serialise). Then FOR SHARE on the grantor's own authority rows — role memberships,
 *     role codes, direct codes, member groups, admission, delegation scope, and (for a sheet grant)
 *     their existing grants on the named sheets — so none of those EXISTING rows can be deleted or
 *     changed between the decision and the commit. The checks that ran before the transaction stay as
 *     fast refusals. THE INSERT-ONLY DOWNGRADE IS NOT COVERED (fix round 2): a row lock holds only rows
 *     that exist, so a downgrade that only INSERTS — a lower direct level on a named sheet for a
 *     grantor who has no direct row there (the sheet-permission page's standard PUT is exactly that:
 *     its DELETE finds no row of theirs and waits on nothing, its INSERT commits at once), or a new
 *     membership in a member group holding a lower level on that sheet (direct beats member group
 *     beats role, permission-service.ts) — waits on nothing, and a named sheet the grant has not
 *     reached yet may STILL BE GRANTED AFTER IT (the same outcome as granting first and downgrading
 *     second).
 *     WHAT OTHER SESSIONS SEE (stated exactly, because switching the page ON is the owner's acceptance
 *     of it): a write that touches NEITHER the role being written NOR the grantor's own authority rows
 *     is not blocked directly by this write's locks (it can still queue behind a blocked session or on
 *     the connection pool — below). WHILE A WRITE HOLDS THE WRITTEN ROLE X's ROW LOCK (for at most
 *     about the in-lock reads, plus — for a sheet grant — up to the 15 s budget and one more G1 call),
 *     each of these waits on it HOLDING A POOL CONNECTION, with no bound from this port unless named:
 *     (a) other writes of THIS port on X (update, rename, sheet grant) — each takes its connection
 *     first and then waits on X's row (bounded by its own 5 s lock_timeout, then 409 BUSY); an update
 *     or a rename does not go through the one-grant-per-process slot, so about 20 of them fill the
 *     default 20-connection pool (measured in review: an unrelated `SELECT 1` waited up to ≈ 5.3 s,
 *     and the grant's next G1 call waited ≈ 3.3 s for a connection); (b) delegation-route
 *     appointments to X, and any session acting as a MEMBER of X that locks all of that user's roles
 *     FOR SHARE — submitting an approval (services/approval-record-link-txn-auth.ts), an approval
 *     write-back (FWB) automation (multitable/automation-executor.ts), writing a record link
 *     (routes/univer-meta.ts) — one connection each, bounded only by that session's own settings.
 *     A record-link session first holds the sheet rows it reads FOR SHARE, so a third party that needs
 *     one of those sheet rows (e.g. a sheet-permission PUT) is blocked INDIRECTLY; if that sheet is on
 *     this grant's list, only the G1 call's 5 s lock_timeout ends it (409 BUSY). (a) and (b) together
 *     can fill the pool, and then every pool user of the process waits for a connection.
 *     A write that touches the grantor's own authority — revoking any role they hold
 *     (`stock-prep_admin` included, by a platform admin, a batch unassign or a protected-role delete),
 *     removing a code from any role they hold, a direct code, a member-group membership, their
 *     admission or delegation scope, or (sheet grant) their grant on a named sheet — WAITS for the
 *     in-flight write, and that wait is NOT bounded by this port's `lock_timeout` (only the other
 *     session's own settings bound it): for a sheet grant it is the in-lock reads, up to the 15 s
 *     budget, and one more G1 call; a grantor who keeps overlapping writes can hold such a revoke off
 *     until the revoker's own statement timeout. A revoke through the sheet-permission routes (which
 *     lock the sheet row FIRST) on a named sheet the grant has not reached yet is a wait PostgreSQL
 *     cannot see as a cycle — the route holds the sheet row and waits on this port's grant row lock,
 *     the G1 call waits on the sheet row — and only the G1 call's own `lock_timeout` breaks it: the
 *     grant answers 409 BUSY after ≈ 5 s, the sheets granted before it stay granted, then the revoke
 *     lands — and nothing is granted after THAT revoke. This holds only when the route's DELETE finds
 *     an existing grant row of the grantor's on that sheet (a role or member-group grant is not the
 *     grantor's direct row): an insert-only downgrade (above) waits on nothing, and a sheet the grant
 *     has not reached yet may still be granted after it. A G1 CALL WAITING FOR A POOL CONNECTION IS
 *     NOT A LOCK WAIT — no `lock_timeout` bounds it: while this grant holds the role row, the waiters
 *     (a) and (b) above can fill the pool; the G1 call then waits up to the pool's connect
 *     timeout (10 s by default), the grant ends in a 500 (the connect-timeout error, not 409 BUSY),
 *     and every other pool user of the process waits for that time too.
 *   * PROJECT SHEETS: ADD-ONLY, WRITE LEVEL, THROUGH G1. This port never writes a sheet grant
 *     itself; the plugin hands it the G1 port call (`grantSheetRoleWrite` via the plugin-scope
 *     wrapper: plugin-owned project sheets only, role subjects only, `spreadsheet:write` literal,
 *     `ON CONFLICT DO NOTHING`). There is no remove path (ADR §11.7). The G1 calls run while this
 *     port's locks are held — so the decision (role, members, grantor, the grantor's EXISTING grant
 *     rows on those sheets) cannot be deleted or changed under them; an insert-only downgrade of the
 *     grantor is not held off (see above) — and each runs in its own transaction on another
 *     connection, so the hold is BOUNDED three ways: every lock wait inside a G1 call is bounded by
 *     the same `lock_timeout` (deps.boundGrantLockWaits → the G1 service sets it transaction-locally),
 *     no further G1 call starts once STOCK_PREP_MEMBERS_GRANT_BUDGET_MS has passed (409 BUSY,
 *     retryable — the grant is idempotent), and at most one grant transaction per process is open at
 *     a time (a second waits WITHOUT a connection, up to the lock timeout), so grants cannot exhaust
 *     the pool by each holding one connection while asking for another.
 *
 * WHO MAY CALL: a platform admin (the DB `admin` role — the legacy token claim and the legacy
 * `users.is_admin` / `users.role` columns are NOT honoured here, the port sees an actor id only), or
 * the `stock-prep` DELEGATED ADMIN — a holder of exactly the role `stock-prep_admin` whose
 * `stock-prep` admission is effective. Everyone else is 403. A delegated admin with no department /
 * member-group scope configured FOR `stock-prep` is 403 ROLE_DELEGATION_SCOPE_REQUIRED, the existing
 * delegation routes' code (admin-users.ts).
 *
 * THE SWITCH: `STOCK_PREP_MEMBERS_PAGE_ENABLED`, exact literal 'true', read per call. Off, every
 * method answers 404 STOCK_PREP_MEMBERS_PAGE_DISABLED before any IO. The plugin route checks the same
 * switch first; this is the second layer, so a future caller of the port cannot skip it.
 */

import { randomBytes } from 'node:crypto'

import { filterEnabledDelegationNamespaces } from '../admin/delegated-scope-activation'
import type { AuditLogOptions } from '../audit/audit'
import { classifyRecoveryConflict, RECOVERY_CONFLICT_HTTP_CODE, RECOVERY_CONFLICT_HTTP_MESSAGE } from '../db/recovery-conflict'
import { atHomeSql } from '../org/grant-target'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { orgRosterCondition } from '../org/org-directory-search'
import { MADE_ROLE_ID, orgRoleCondition, storeRoleHomeOrg } from '../org/role-home-org'
import { deriveDelegatedAdminNamespace, lockNamespaceAdmissionReads, roleIdMatchesNamespace } from '../rbac/namespace-admission'

// ── vocabulary ─────────────────────────────────────────────────────────────────────────────────

export const STOCK_PREP_MEMBERS_PAGE_ENABLED_ENV = 'STOCK_PREP_MEMBERS_PAGE_ENABLED'
export const STOCK_PREP_MEMBERS_PAGE_DISABLED_CODE = 'STOCK_PREP_MEMBERS_PAGE_DISABLED'

export const STOCK_PREP_MEMBERS_NAMESPACE = 'stock-prep'
export const STOCK_PREP_DELEGATED_ADMIN_ROLE_ID = 'stock-prep_admin'
/** Seeded by S5a (R-39). A missing one is reported as "not installed", never created here. */
export const STOCK_PREP_BUILTIN_ROLE_IDS = Object.freeze([
  'stock-prep_admin',
  'stock-prep_puller',
  'stock-prep_developer',
  'stock-prep_frontline',
] as const)
/**
 * The built-ins' display names as the page renders them (zh and en). A custom role may not take one
 * of them — with or without a 「（内置）」 marker, in any width / case / spacing — so a custom role
 * cannot pose as a built-in on the page or in an appoint list (fix round 1, S8).
 *
 * `stock-prep_frontline` is 「操作人员」 / "Operator" since the owner ruling of 2026-10-12 (R-39;
 * migration zzzz20261012090000). Its previous name 「一线填写」 / "Floor operator" stays reserved: an
 * instance not yet upgraded, or one where that migration left the name as found, still shows it.
 */
export const STOCK_PREP_BUILTIN_ROLE_DISPLAY_NAMES = Object.freeze([
  '备料主管理员',
  '数据管理员（拉取人员）',
  '开发成员',
  '操作人员',
  '一线填写',
  'Main administrator',
  'Data manager (puller)',
  'Developer',
  'Operator',
  'Floor operator',
] as const)
/**
 * Display names of roles OUTSIDE the stock-prep namespace that the stock-prep line itself created,
 * reserved the same way (#6348 follow-up, 2026-10-14): 「审批与提交」 is the display name of the platform
 * role `approvals_operator` that the floor-role move script's option ① split step creates
 * (DEFAULT_SPLIT_ROLE_NAME in scripts/ops/stock-preparation-migrate-legacy-operator-role.mjs; created
 * on the demo server 2026-10-13). It carries the approval codes the floor staff kept, so a second role
 * under that name would pose as it in every appoint list. Kept apart from
 * STOCK_PREP_BUILTIN_ROLE_DISPLAY_NAMES, which the script copies to refuse SPLIT role names — the split
 * role itself must stay free to take this name.
 */
export const STOCK_PREP_RESERVED_PLATFORM_ROLE_DISPLAY_NAMES = Object.freeze([
  '审批与提交',
] as const)
export const STOCK_PREP_CUSTOM_ROLE_ID_PREFIX = 'stock-prep_c_'
export const STOCK_PREP_CUSTOM_ROLE_ID_PATTERN = MADE_ROLE_ID

export const STOCK_PREP_READ_CODE = 'stock-prep:read'
export const STOCK_PREP_OPERATE_CODE = 'stock-prep:operate'
export const STOCK_PREP_ADMIN_CODE = 'stock-prep:admin'
export const STOCK_PREP_PULL_CODE = 'stock-prep:pull'
/** The four `stock-prep:*` codes (byte-equal to the plugin's STOCK_PREP_PERMISSION_CODES; pinned). */
export const STOCK_PREP_MEMBERS_PERMISSION_CODES = Object.freeze([
  STOCK_PREP_READ_CODE,
  STOCK_PREP_OPERATE_CODE,
  STOCK_PREP_ADMIN_CODE,
  STOCK_PREP_PULL_CODE,
] as const)
/** What a custom role may carry. Written here, never read from the request or the DB. */
export const STOCK_PREP_CUSTOM_ROLE_SELECTABLE_CODES = Object.freeze([
  STOCK_PREP_READ_CODE,
  STOCK_PREP_OPERATE_CODE,
  STOCK_PREP_PULL_CODE,
] as const)

export const STOCK_PREP_CUSTOM_ROLE_NAME_MAX = 64
/** At most this many entries in a request's `permissionCodes` (duplicates count) — 400 before any IO. */
export const STOCK_PREP_CUSTOM_ROLE_MAX_CODES = 16
export const STOCK_PREP_CUSTOM_ROLE_MAX_SHEETS_PER_CALL = 50
/** At most this many custom roles per deployment — a delegated admin cannot grow the role table without bound. */
export const STOCK_PREP_CUSTOM_ROLE_MAX = 100
export const STOCK_PREP_MEMBERS_AUDIT_LIMIT = 50
/** The bounded wait for every lock a write takes (`lock_timeout`, transaction-local) — G1 calls included. */
export const STOCK_PREP_MEMBERS_LOCK_TIMEOUT_MS = 5000
/** No further G1 call starts once a sheet grant has held its locks this long (409 BUSY, retryable). */
export const STOCK_PREP_MEMBERS_GRANT_BUDGET_MS = 15000
export const STOCK_PREP_MEMBERS_BUSY_CODE = 'STOCK_PREP_MEMBERS_BUSY'
const CUSTOM_ROLE_ID_ATTEMPTS = 5
const AUDIT_SOURCE = 'stock-prep-members'
const SHEET_ID_PATTERN = /^[A-Za-z0-9_:.-]{1,128}$/
/** SQLSTATE lock_not_available (lock_timeout expired) and deadlock_detected: both retryable here. */
const LOCK_WAIT_SQLSTATES = new Set(['55P03', '40P01'])
const DEADLOCK_SQLSTATE = '40P01'

/**
 * THE LOCKS every write takes, in this order, at the start of its transaction (pinned by SM-22). No
 * table lock: nothing here stops a `user_roles` write that touches neither the role being written nor
 * the grantor's own rows.
 *   1. the transaction-local `lock_timeout` — every wait below is bounded;
 *   2. EITHER the custom role's row `FOR UPDATE` (update, rename, sheet grant) — FIRST, the order the
 *      delegation route (admin-users.ts) and the role-assignment writers (rbac/role-assignment.ts) use:
 *      they take the same row `FOR SHARE` before they write `user_roles`, and the role editor
 *      (routes/roles.ts) takes it `FOR UPDATE` before it touches `role_permissions` (its DELETE too,
 *      which for a protected role then removes the role's `user_roles` and `role_permissions` rows —
 *      after the row lock, the same order), so the paths queue
 *      on one row instead of each holding what the other waits for (the 40P01 of the table-lock
 *      design). ONE 40P01 REMAINS, between two updates of THIS port on DIFFERENT roles whose grantors
 *      each hold the other's role (A, a member of Z, edits X while B, a member of X, edits Z): each
 *      holds a FOR SHARE lock on the other role's codes and then removes a code of its own role.
 *      PostgreSQL breaks it after `deadlock_timeout`; the victim rolled back entirely, and an update
 *      re-runs its whole transaction ONCE (every lock and every check again) before it answers 409
 *      BUSY. Leaving those codes unlocked instead would let the grantor's codes change under the
 *      decision. A delegated appointment to this role therefore waits for this commit and then reads
 *      the codes this transaction wrote. The role's state is read in a SEPARATE statement after the
 *      lock is granted, so it is the committed state, not the snapshot the locking statement began
 *      with;
 *      OR, for a create, the per-namespace advisory lock — the role does not exist yet, and the
 *      100-cap is a count over a set (two creates that both count 99 would both insert), which only a
 *      lock on something other than a row can serialise. Only creates take it;
 *   3. a shared lock on the grantor's namespace-admission key. The delegation activation writer
 *      takes it exclusively, so this also protects the decision before any activation row exists;
 *   4. FOR SHARE on the grantor's own authority rows — their role memberships (the caller tier and
 *      every role-derived code), the codes of those roles, their direct codes, their member groups,
 *      their admission and their delegation scope — so those EXISTING rows cannot be deleted under the
 *      decision (a new row, e.g. a new member-group membership, is not held off);
 *   5. (sheet grant only) FOR SHARE on the grantor's existing grants on the named sheets — direct,
 *      member-group and role subjects, the rows the grid's write decision reads — so the grantor's
 *      EXISTING grant rows on a sheet cannot be deleted or changed between the in-lock check and the
 *      G1 call (N3). It does NOT stop an insert-only downgrade (a lower direct row for a grantor with
 *      no direct row there, or a new membership in a lower-level member group): that waits on nothing,
 *      and a sheet not reached yet may still be granted after it (see the header). The sheet
 *      row (`meta_sheets`) is deliberately NOT locked: the G1 call takes it `FOR UPDATE` on its own
 *      connection while these locks are held, and would wait on this transaction. A sheet-permission
 *      route that DOES hold that sheet row and then edits the grantor's grant on it waits here while
 *      the G1 call waits on it — broken only by the G1 call's `lock_timeout` (409 BUSY; see the header,
 *      WHAT OTHER SESSIONS SEE; real-DB LR-04 (c)).
 */
export const STOCK_PREP_MEMBERS_LOCK_TIMEOUT_SQL = "SELECT set_config('lock_timeout', $1, true)"
export const STOCK_PREP_MEMBERS_ADVISORY_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtext($1::text), hashtext($2::text))'
export const STOCK_PREP_MEMBERS_ADVISORY_LOCK_KEY = Object.freeze([STOCK_PREP_MEMBERS_NAMESPACE, 'members-port'] as const)
export const STOCK_PREP_MEMBERS_ROLE_ROW_LOCK_SQL = 'SELECT id FROM roles WHERE id = $1 FOR UPDATE'
export const STOCK_PREP_MEMBERS_GRANTOR_LOCK_SQL = Object.freeze([
  'SELECT ur.role_id FROM user_roles ur WHERE ur.user_id = $1 FOR SHARE',
  'SELECT rp.role_id FROM role_permissions rp WHERE rp.role_id IN (SELECT ur.role_id FROM user_roles ur WHERE ur.user_id = $1) FOR SHARE',
  'SELECT up.permission_code FROM user_permissions up WHERE up.user_id = $1 FOR SHARE',
  'SELECT gm.group_id FROM platform_member_group_members gm WHERE gm.user_id = $1 FOR SHARE',
  'SELECT una.namespace FROM user_namespace_admissions una WHERE una.user_id = $1 FOR SHARE',
  'SELECT s.namespace FROM delegated_role_admin_scopes s WHERE s.admin_user_id = $1 FOR SHARE',
  'SELECT g.namespace FROM delegated_role_admin_member_groups g WHERE g.admin_user_id = $1 FOR SHARE',
] as const)
/** Lock 5: the grantor's grants on the named sheets — the subject predicate of permission-service.ts `loadSheetPermissionScopeMap`. */
export const STOCK_PREP_MEMBERS_GRANTOR_SHEET_LOCK_SQL = `SELECT sp.sheet_id
  FROM spreadsheet_permissions sp
 WHERE sp.sheet_id = ANY($2::text[])
   AND (
     (sp.subject_type = 'user' AND sp.subject_id = $1)
     OR (sp.subject_type = 'member-group' AND sp.subject_id IN (SELECT gm.group_id::text FROM platform_member_group_members gm WHERE gm.user_id = $1))
     OR (sp.subject_type = 'role' AND sp.subject_id IN (SELECT ur.role_id FROM user_roles ur WHERE ur.user_id = $1))
   )
   FOR SHARE OF sp`

export function stockPrepMembersPageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[STOCK_PREP_MEMBERS_PAGE_ENABLED_ENV] === 'true'
}

export class StockPrepMembersError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'StockPrepMembersError'
    this.status = status
    this.code = code
    this.details = details
  }
}

// ── the ladder, transcribed (pinned against the plugin's satisfiesStockPrepAccess) ───────────────

/**
 * Is `code` effective for a principal holding `held` (real codes, namespace-admission filtered)?
 * The plugin's ladder, restricted to the four codes: platform admin and `stock-prep:admin` satisfy
 * read / operate / pull; operate needs read; pull needs operate and read. Unknown codes: false.
 */
export function stockPrepCodeEffective(held: readonly string[], isPlatformAdmin: boolean, code: string): boolean {
  if (!(STOCK_PREP_MEMBERS_PERMISSION_CODES as readonly string[]).includes(code)) return false
  if (isPlatformAdmin) return true
  if (held.includes(STOCK_PREP_ADMIN_CODE)) return true
  if (code === STOCK_PREP_ADMIN_CODE) return false
  if (code === STOCK_PREP_READ_CODE) return held.includes(STOCK_PREP_READ_CODE)
  const operate = held.includes(STOCK_PREP_OPERATE_CODE) && held.includes(STOCK_PREP_READ_CODE)
  if (code === STOCK_PREP_OPERATE_CODE) return operate
  return operate && held.includes(STOCK_PREP_PULL_CODE)
}

/**
 * The codes on a role that this page may NOT hand out: anything outside the selectable list (a
 * platform code, `stock-prep:admin`, an unknown `stock-prep:x`). A role with any of them is locked
 * here (S1). Pure.
 */
export function stockPrepForeignRoleCodes(codes: readonly string[]): string[] {
  return codes.filter((code) => !(STOCK_PREP_CUSTOM_ROLE_SELECTABLE_CODES as readonly string[]).includes(code))
}

// ── pure request checks (no IO) ──────────────────────────────────────────────────────────────────

/**
 * INVARIANT 2 (and the code half of invariant 1's outer bound). Pure; runs before any IO.
 * Order, each with its own code so each check is individually observable:
 *   not an array / > 16 entries / not a string → 400 STOCK_PREP_CUSTOM_ROLE_CODES_INVALID
 *   outside `stock-prep:*`       → 400 STOCK_PREP_CUSTOM_ROLE_PLATFORM_CODE_FORBIDDEN
 *   not one of the four codes    → 400 STOCK_PREP_CUSTOM_ROLE_CODE_UNKNOWN
 *   not selectable (admin)       → 400 STOCK_PREP_CUSTOM_ROLE_CODE_NOT_SELECTABLE
 */
export function normalizeStockPrepCustomRoleCodes(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_CODES_INVALID', 'permissionCodes must be an array of permission codes', { field: 'permissionCodes' })
  }
  if (raw.length > STOCK_PREP_CUSTOM_ROLE_MAX_CODES) {
    throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_CODES_INVALID', `permissionCodes may list at most ${STOCK_PREP_CUSTOM_ROLE_MAX_CODES} entries`, { field: 'permissionCodes', max: STOCK_PREP_CUSTOM_ROLE_MAX_CODES })
  }
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_CODES_INVALID', 'every permission code must be a non-empty string', { field: 'permissionCodes' })
    }
    const code = entry.trim()
    if (!code.startsWith(`${STOCK_PREP_MEMBERS_NAMESPACE}:`)) {
      // Values-free: the refused code is not echoed.
      throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_PLATFORM_CODE_FORBIDDEN', 'a stock-prep custom role may carry stock-prep:* codes only', { field: 'permissionCodes' })
    }
    if (!(STOCK_PREP_MEMBERS_PERMISSION_CODES as readonly string[]).includes(code)) {
      throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_CODE_UNKNOWN', 'not one of the four stock-prep permission codes', { field: 'permissionCodes' })
    }
    if (!(STOCK_PREP_CUSTOM_ROLE_SELECTABLE_CODES as readonly string[]).includes(code)) {
      throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_CODE_NOT_SELECTABLE', 'stock-prep:admin is not selectable for a custom role', { field: 'permissionCodes' })
    }
    if (!out.includes(code)) out.push(code)
  }
  return out
}

/** Compare the complete stored set. */
function normalizeExpectedRoleCodes(raw: unknown): Set<string> {
  if (!Array.isArray(raw) || raw.length > STOCK_PREP_CUSTOM_ROLE_MAX_CODES
    || raw.some((code) => typeof code !== 'string' || !code.trim())) {
    throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_CODES_INVALID', 'Refresh permissions and try again.', { field: 'expectedPermissionCodes' })
  }
  return new Set(raw.map((code: string) => code.trim()))
}

/**
 * The comparison form of a role name: Unicode-compatibility folded (full-width brackets and letters
 * become their ASCII forms), every space / invisible format character removed, lower-cased, and a
 * trailing 「（内置）」 / "(built-in)" marker in any bracket dropped.
 */
export function canonicalStockPrepRoleName(raw: string): string {
  const folded = raw.normalize('NFKC').replace(/[\p{Z}\p{Cf}\s]+/gu, '').toLowerCase()
  return folded.replace(/[\p{Ps}\p{Pi}]?(?:内置|built-?in)[\p{Pe}\p{Pf}]?$/u, '')
}

/**
 * RESERVED DISPLAY NAMES (#6348 follow-up, 2026-10-14; moved here in fix round 1 so routes/roles.ts and
 * the S8 custom-role check below read ONE table). Every role a core migration seeds, plus the
 * platform role the stock-prep floor-role move creates, by OWNER id and the display names that id
 * owns. A name is compared in the S8 form (`canonicalStockPrepRoleName`: NFKC, every space / format
 * character dropped, lower-cased, a trailing 「（内置）」 / "(built-in)" marker dropped), and each owner id
 * is itself reserved as a name. Through POST / PUT a role may take a reserved name only if it is that
 * name's owner (an S8 custom role, `stock-prep_c_<hex>`, never is) — so no role can be born as, or
 * renamed to, `admin` (a role whose trimmed display name
 * is `admin` makes its members approval administrators: approval-record-link-txn-auth.ts and
 * multitable/automation-approval-template-access.ts test `roles.has('admin')` over role ids AND
 * display names), nor pose as a built-in in 角色管理 and every appoint list. routes/roles.ts never
 * refuses a PUT that leaves the stored name as it is (trimmed), so a legacy role already carrying such
 * a name stays editable.
 *
 * Sources: admin / user — migrations/054_create_users_table.sql; attendance_* —
 * zzzz20260208100000_create_roles_table.ts; plugin_elearning_* —
 * zzzz20260826140000_add_elearning_role_templates.ts; stock-prep_* — the S8 list
 * (STOCK_PREP_BUILTIN_ROLE_DISPLAY_NAMES, seeded by zzzz20261010124500, frontline renamed by
 * zzzz20261012090000); approvals_operator — STOCK_PREP_RESERVED_PLATFORM_ROLE_DISPLAY_NAMES.
 * roles-put-permission-set.test.ts pins the table to cover those lists.
 */
export const RESERVED_ROLE_DISPLAY_NAME_OWNERS: ReadonlyArray<readonly [ownerId: string, names: readonly string[]]> = Object.freeze([
  ['admin', ['管理员']],
  ['user', ['普通用户']],
  ['attendance_employee', ['Attendance Employee']],
  ['attendance_approver', ['Attendance Approver']],
  ['attendance_importer', ['Attendance Importer']],
  ['attendance_admin', ['Attendance Admin']],
  ['plugin_elearning_viewer', ['E-learning Viewer']],
  ['plugin_elearning_operator', ['E-learning Operator']],
  ['plugin_elearning_admin', ['E-learning Admin']],
  ['stock-prep_admin', ['备料主管理员', 'Main administrator']],
  ['stock-prep_puller', ['数据管理员（拉取人员）', 'Data manager (puller)']],
  ['stock-prep_developer', ['开发成员', 'Developer']],
  ['stock-prep_frontline', ['操作人员', '一线填写', 'Operator', 'Floor operator']],
  ['approvals_operator', ['审批与提交']],
] as const)

const RESERVED_ROLE_NAME_OWNER_BY_CANONICAL: ReadonlyMap<string, string> = (() => {
  const owners = new Map<string, string>()
  for (const [ownerId, names] of RESERVED_ROLE_DISPLAY_NAME_OWNERS) {
    for (const name of [ownerId, ...names]) owners.set(canonicalStockPrepRoleName(name), ownerId)
  }
  return owners
})()

/** The id that owns `name` when it is a reserved display name (S8 comparison form), else null. */
export function reservedRoleDisplayNameOwner(name: unknown): string | null {
  return RESERVED_ROLE_NAME_OWNER_BY_CANONICAL.get(canonicalStockPrepRoleName(String(name ?? ''))) ?? null
}

export function normalizeStockPrepCustomRoleName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_NAME_INVALID', 'name must be a string', { field: 'name' })
  }
  const name = raw.trim()
  // eslint-disable-next-line no-control-regex
  if (name.length === 0 || name.length > STOCK_PREP_CUSTOM_ROLE_NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_NAME_INVALID', `name must be 1-${STOCK_PREP_CUSTOM_ROLE_NAME_MAX} printable characters`, { field: 'name' })
  }
  const canonical = canonicalStockPrepRoleName(name)
  // Every reserved display name refuses a custom role — the S8 built-ins and their ids, 「审批与提交」,
  // `admin` and the seeded platform roles (#6348 fix round 1: ONE table with POST / PUT /api/roles;
  // a custom role id is never an owner id in RESERVED_ROLE_DISPLAY_NAME_OWNERS).
  if (canonical.length === 0 || reservedRoleDisplayNameOwner(name) !== null) {
    throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_NAME_RESERVED', 'a custom role may not take a built-in role\'s name', { field: 'name' })
  }
  return name
}

/**
 * THE ROLE-ID FENCE for every write this port makes (create's generated id and update / grant's
 * named id). Pure. Four checks, in order, each with its own code:
 *   (a) inside the `stock-prep` namespace          → 403 STOCK_PREP_ROLE_OUTSIDE_NAMESPACE
 *   (b) not a delegated-admin id (`_admin` suffix) → 403 STOCK_PREP_ROLE_ADMIN_SUFFIX_FORBIDDEN
 *   (c) not one of the four built-in ids           → 403 STOCK_PREP_BUILTIN_ROLE_READ_ONLY
 *   (d) the server-generated custom-role shape     → 403 STOCK_PREP_ROLE_NOT_CUSTOM
 */
export function assertStockPrepCustomRoleIdWritable(raw: unknown): string {
  const roleId = typeof raw === 'string' ? raw.trim() : ''
  if (!roleId || !roleIdMatchesNamespace(roleId, STOCK_PREP_MEMBERS_NAMESPACE)) {
    throw new StockPrepMembersError(403, 'STOCK_PREP_ROLE_OUTSIDE_NAMESPACE', 'this page writes roles of the stock-prep namespace only', { field: 'roleId' })
  }
  if (deriveDelegatedAdminNamespace(roleId) !== null) {
    throw new StockPrepMembersError(403, 'STOCK_PREP_ROLE_ADMIN_SUFFIX_FORBIDDEN', 'a role whose id ends in _admin is a delegated-admin role and is never written here', { field: 'roleId' })
  }
  if ((STOCK_PREP_BUILTIN_ROLE_IDS as readonly string[]).includes(roleId)) {
    throw new StockPrepMembersError(403, 'STOCK_PREP_BUILTIN_ROLE_READ_ONLY', 'the built-in stock-prep roles are read-only here', { field: 'roleId' })
  }
  if (!STOCK_PREP_CUSTOM_ROLE_ID_PATTERN.test(roleId)) {
    throw new StockPrepMembersError(403, 'STOCK_PREP_ROLE_NOT_CUSTOM', 'only server-generated custom roles (stock-prep_c_…) are written here', { field: 'roleId' })
  }
  return roleId
}

function normalizeActorId(raw: unknown): string {
  const actorId = typeof raw === 'string' ? raw.trim() : (typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : '')
  if (!actorId) throw new StockPrepMembersError(401, 'STOCK_PREP_MEMBERS_UNAUTHENTICATED', 'authentication required')
  return actorId
}

function sqlStateOf(error: unknown): string {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' ? code : ''
}

// ── the port ─────────────────────────────────────────────────────────────────────────────────────

export type StockPrepMembersQueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number | null }>

/**
 * The four decision reads take an optional `query`: absent, they read through the pool (the fast
 * refusals before a write's transaction, and `describe`); present — always, inside a write's
 * transaction — they run every statement on THAT transaction's connection, so the decision is made
 * on what the transaction's locks protect and the DECISION takes no second pool connection while they
 * are held (a sheet grant's G1 calls, the plugin's ownership hooks and its audit row do; see the header).
 */
export interface StockPrepMembersDeps {
  query: StockPrepMembersQueryFn
  transaction: <T>(fn: (query: StockPrepMembersQueryFn) => Promise<T>) => Promise<T>
  /** DB `admin` role membership (rbac/service.ts `isAdmin`). */
  isPlatformAdmin: (userId: string, query?: StockPrepMembersQueryFn) => Promise<boolean>
  /** The actor's CURRENT effective codes (fresh, admission-filtered — rbac/service.ts). */
  listEffectivePermissions: (userId: string, query?: StockPrepMembersQueryFn) => Promise<string[]>
  /** namespace-admission.ts `userHasEffectiveNamespaceAccess`. */
  hasEffectiveNamespaceAdmission: (userId: string, namespace: string, query?: StockPrepMembersQueryFn) => Promise<boolean>
  /** The grid's own readability decision (permission-service.ts `resolveReadableSheetIds`), fresh. */
  resolveReadableSheetIds: (userId: string, sheetIds: string[], authenticatedTenantId?: string) => Promise<Set<string>>
  /**
   * Of `sheetIds`, the ones the actor may FULLY write (create / edit / delete any record — not
   * write-own only) on a live sheet, decided by the grid's own capability resolver
   * (permission-service.ts `resolveSheetCapabilitiesForAccess`), fresh. The G1 grant hands out
   * `spreadsheet:write`, so this — not readability — is the grantor bound for a project sheet.
   */
  resolveWritableSheetIds: (userId: string, sheetIds: string[], query?: StockPrepMembersQueryFn, authenticatedTenantId?: string) => Promise<Set<string>>
  /**
   * Runs ONE G1 call with every lock wait inside it bounded by `lockTimeoutMs` (host: the G1
   * service's `runWithStockPreparationProjectSheetGrantLockTimeout`). The G1 call opens its own
   * transaction on another connection while this port's locks are held; this is what keeps a sheet
   * row held elsewhere from holding them until the statement timeout.
   */
  boundGrantLockWaits: <T>(lockTimeoutMs: number, fn: () => Promise<T>) => Promise<T>
  auditLog: (entry: AuditLogOptions) => Promise<void>
  invalidateUserPerms: (userId: string) => void
  env?: () => NodeJS.ProcessEnv
  randomSuffix?: () => string
  /** Overrides STOCK_PREP_MEMBERS_GRANT_BUDGET_MS (tests). */
  grantBudgetMs?: number
}

export interface StockPrepMembersCaller {
  actorId: string
  isPlatformAdmin: boolean
  delegated: boolean
}

export interface StockPrepMembersGrantTarget {
  sheetId: string
  /** The plugin's G1 call for THIS sheet and THIS role (grantSheetRoleWrite through plugin-scope). */
  grant: (checkBudget: () => number) => Promise<{ granted: boolean }>
}

export interface StockPrepMembersPort {
  describe(input: { actorId: unknown; authenticatedTenantId?: string }): Promise<Record<string, unknown>>
  createCustomRole(input: { actorId: unknown; authenticatedTenantId?: string; name: unknown; permissionCodes: unknown }): Promise<Record<string, unknown>>
  updateCustomRole(input: { actorId: unknown; authenticatedTenantId?: string; roleId: unknown; name?: unknown; permissionCodes?: unknown; expectedPermissionCodes?: unknown }): Promise<Record<string, unknown>>
  grantCustomRoleProjectSheets(input: {
    actorId: unknown
    authenticatedTenantId?: string
    roleId: unknown
    resolveTargets: () => Promise<StockPrepMembersGrantTarget[]>
  }): Promise<Record<string, unknown>>
}

type RoleRow = { id: string; name: string; permissions: string[] }
type MemberRow = { role_id: string; user_id: string; name: string | null; email: string | null; username: string | null; admission_enabled: boolean | null }

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : []
}

/**
 * The delegated scope, batched: of `userIds`, the ones inside the actor's departments or member
 * groups FOR `stock-prep`. `delegated_role_admin_scopes.include_children` decides the department
 * walk. False keeps that exact active department. True also walks active descendants in the same
 * integration. The walk is a union: a true ancestor still contributes its descendants when a
 * descendant row is itself false. A department that is not a seed and not under a true seed is not
 * added. Member groups are unchanged. `loadScopedUserIds` is the only reader; the member-access
 * refusal and the describe out-of-scope count both use it.
 */
export const STOCK_PREP_MEMBERS_SCOPED_USERS_SQL = `WITH RECURSIVE seed_departments AS (
    SELECT DISTINCT d.id, d.integration_id, d.external_department_id, s.include_children
    FROM delegated_role_admin_scopes s
    JOIN directory_departments d ON d.id = s.directory_department_id
    WHERE s.admin_user_id = $1
      AND s.namespace = $2
      AND d.is_active = true
  ),
  allowed_departments AS (
    SELECT id, integration_id, external_department_id, include_children
    FROM seed_departments
    UNION
    SELECT child.id, child.integration_id, child.external_department_id, TRUE AS include_children
    FROM directory_departments child
    JOIN allowed_departments parent
      ON child.integration_id = parent.integration_id
     AND child.external_parent_department_id = parent.external_department_id
    WHERE parent.include_children IS TRUE
      AND child.is_active = true
  ),
  allowed_groups AS (
    SELECT DISTINCT gscope.group_id
    FROM delegated_role_admin_member_groups gscope
    WHERE gscope.admin_user_id = $1
      AND gscope.namespace = $2
  )
  SELECT DISTINCT l.local_user_id AS user_id
  FROM directory_account_links l
  JOIN directory_accounts a
    ON a.id = l.directory_account_id
   AND a.is_active = true
  JOIN directory_account_departments ad
    ON ad.directory_account_id = a.id
  JOIN allowed_departments scoped
    ON scoped.id = ad.directory_department_id
  WHERE l.link_status = 'linked'
    AND l.local_user_id = ANY($3::text[])
  UNION
  SELECT DISTINCT gm.user_id
  FROM platform_member_group_members gm
  JOIN allowed_groups scoped_groups
    ON scoped_groups.group_id = gm.group_id
  WHERE gm.user_id = ANY($3::text[])`

/** Scope REQUIRED: at least one department or member-group scope for `stock-prep` (admin-users.ts joins). */
export const STOCK_PREP_MEMBERS_SCOPE_CONFIGURED_SQL = `SELECT (
    EXISTS (
      SELECT 1
      FROM delegated_role_admin_scopes s
      JOIN directory_departments d ON d.id = s.directory_department_id
      JOIN directory_integrations i ON i.id = d.integration_id
      WHERE s.admin_user_id = $1 AND s.namespace = $2
    )
    OR EXISTS (
      SELECT 1
      FROM delegated_role_admin_member_groups gscope
      JOIN platform_member_groups g ON g.id = gscope.group_id
      WHERE gscope.admin_user_id = $1 AND gscope.namespace = $2
    )
  ) AS configured`

/** The caller tier's role check: EXACTLY `stock-prep_admin` (an equality, never a pattern). */
export const STOCK_PREP_MEMBERS_DELEGATED_ADMIN_HELD_SQL = 'SELECT 1 AS held FROM user_roles WHERE user_id = $1 AND role_id = $2 LIMIT 1'

/**
 * One custom role's name and codes. Inside a write it is a plain read issued AFTER
 * STOCK_PREP_MEMBERS_ROLE_ROW_LOCK_SQL was granted, so it reads what a role editor that held the row
 * just committed.
 */
export const STOCK_PREP_MEMBERS_CUSTOM_ROLE_STATE_SQL = `SELECT r.id, r.name,
       COALESCE((SELECT array_agg(rp.permission_code ORDER BY rp.permission_code) FROM role_permissions rp WHERE rp.role_id = r.id), ARRAY[]::text[]) AS permissions
  FROM roles r
 WHERE r.id = $1`

function withoutOrganizationError(): StockPrepMembersError {
  return new StockPrepMembersError(403, 'SESSION_ORG_REQUIRED', 'a custom role belongs to the organization of the session')
}

function membersBusyError(): StockPrepMembersError {
  return new StockPrepMembersError(409, STOCK_PREP_MEMBERS_BUSY_CODE, 'another change to stock-prep members is in progress; retry shortly', { retryable: true })
}

/**
 * ONE SHEET-GRANT TRANSACTION AT A TIME IN THIS PROCESS. A sheet grant is the one write that, while
 * its transaction holds a pool connection, needs more of them (each G1 call opens its own
 * transaction; the plugin's ownership hooks and audit row read and write on the pool). Without this,
 * as many concurrent grants as the pool has connections could each hold one and wait for another —
 * every request on the process stalled until the connect timeout. A grant that finds the slot taken
 * waits for it WITHOUT holding a connection, for at most `waitMs`, then answers 409 BUSY (retryable).
 * Creates and updates need no second connection and do not take it.
 */
const grantSlot: { busy: boolean; queue: Array<() => void> } = { busy: false, queue: [] }

async function withGrantSlot<T>(waitMs: number, fn: () => Promise<T>): Promise<T> {
  if (grantSlot.busy) {
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        const at = grantSlot.queue.indexOf(wake)
        if (at >= 0) grantSlot.queue.splice(at, 1)
        reject(membersBusyError())
      }, waitMs)
      grantSlot.queue.push(wake)
    })
  } else {
    grantSlot.busy = true
  }
  try {
    return await fn()
  } finally {
    const next = grantSlot.queue.shift()
    // Hand the slot straight to the next waiter (it stays busy), or free it.
    if (next) next()
    else grantSlot.busy = false
  }
}

/** What a locked write locks first: the custom role's row, or (a create) the namespace's advisory lock. */
type LockedWriteTarget =
  | { kind: 'create' }
  | { kind: 'role'; roleId: string; sheetIds?: readonly string[] }

export function createStockPrepMembersPort(deps: StockPrepMembersDeps): StockPrepMembersPort {
  const readEnv = deps.env ?? (() => process.env)
  const randomSuffix = deps.randomSuffix ?? (() => randomBytes(4).toString('hex'))
  const grantBudgetMs = typeof deps.grantBudgetMs === 'number' && deps.grantBudgetMs > 0 ? deps.grantBudgetMs : STOCK_PREP_MEMBERS_GRANT_BUDGET_MS

  /** THE SWITCH — first, pure, before any IO. */
  function assertEnabled(): void {
    if (!stockPrepMembersPageEnabled(readEnv())) {
      throw new StockPrepMembersError(404, STOCK_PREP_MEMBERS_PAGE_DISABLED_CODE, `the stock-prep members page is disabled on this deployment (${STOCK_PREP_MEMBERS_PAGE_ENABLED_ENV} is not 'true')`)
    }
  }

  /**
   * THE CALLER TIER. Platform admin (DB) → admitted. Otherwise the actor must hold the role
   * `stock-prep_admin`, have enabled delegation and an effective `stock-prep` admission, else 403;
   * and a delegated admin must have a department / member-group scope for `stock-prep`, else 403
   * ROLE_DELEGATION_SCOPE_REQUIRED. Every write runs it twice: before its transaction (a fast
   * refusal, on the pool) and again inside it, under the locks and on the transaction's own
   * connection (`txQuery`), where the answer decides.
   */
  async function resolveCaller(rawActorId: unknown, txQuery?: StockPrepMembersQueryFn): Promise<StockPrepMembersCaller> {
    const actorId = normalizeActorId(rawActorId)
    const run = txQuery ?? deps.query
    if (await (txQuery ? deps.isPlatformAdmin(actorId, txQuery) : deps.isPlatformAdmin(actorId))) return { actorId, isPlatformAdmin: true, delegated: false }
    const held = await run(STOCK_PREP_MEMBERS_DELEGATED_ADMIN_HELD_SQL, [actorId, STOCK_PREP_DELEGATED_ADMIN_ROLE_ID])
    if ((held.rows as unknown[]).length === 0) {
      throw new StockPrepMembersError(403, 'STOCK_PREP_MEMBERS_FORBIDDEN', 'only a platform administrator or the stock-prep main administrator may manage stock-prep members')
    }
    const namespaces = await filterEnabledDelegationNamespaces(run, actorId, [STOCK_PREP_MEMBERS_NAMESPACE])
    if (namespaces.length === 0) {
      throw new StockPrepMembersError(403, 'STOCK_PREP_MEMBERS_FORBIDDEN', 'delegation is disabled for this stock-prep main administrator')
    }
    const admitted = txQuery
      ? await deps.hasEffectiveNamespaceAdmission(actorId, STOCK_PREP_MEMBERS_NAMESPACE, txQuery)
      : await deps.hasEffectiveNamespaceAdmission(actorId, STOCK_PREP_MEMBERS_NAMESPACE)
    if (!admitted) {
      throw new StockPrepMembersError(403, 'STOCK_PREP_MEMBERS_FORBIDDEN', 'the stock-prep main administrator role is held but its plugin admission is not enabled', { reason: 'admission' })
    }
    const scope = await run(STOCK_PREP_MEMBERS_SCOPE_CONFIGURED_SQL, [actorId, STOCK_PREP_MEMBERS_NAMESPACE])
    const configured = (scope.rows as Array<{ configured?: unknown }>)[0]?.configured === true
    if (!configured) {
      throw new StockPrepMembersError(403, 'ROLE_DELEGATION_SCOPE_REQUIRED', 'No delegated department or member-group scope is configured for your plugin admin role')
    }
    return { actorId, isPlatformAdmin: false, delegated: true }
  }

  /** INVARIANT 1, code half: what this grantor may hand out, read fresh (on `txQuery` inside a write). */
  async function grantorSelectableCodes(caller: StockPrepMembersCaller, txQuery?: StockPrepMembersQueryFn): Promise<string[]> {
    const held = caller.isPlatformAdmin
      ? []
      : txQuery
        ? await deps.listEffectivePermissions(caller.actorId, txQuery)
        : await deps.listEffectivePermissions(caller.actorId)
    return (STOCK_PREP_CUSTOM_ROLE_SELECTABLE_CODES as readonly string[])
      .filter((code) => stockPrepCodeEffective(held, caller.isPlatformAdmin, code))
  }

  async function assertCodesWithinGrantor(caller: StockPrepMembersCaller, codes: readonly string[], txQuery?: StockPrepMembersQueryFn): Promise<void> {
    if (codes.length === 0) return
    const allowed = await grantorSelectableCodes(caller, txQuery)
    const exceeding = codes.filter((code) => !allowed.includes(code))
    if (exceeding.length > 0) {
      throw new StockPrepMembersError(403, 'STOCK_PREP_CUSTOM_ROLE_EXCEEDS_GRANTOR', 'a custom role may not carry a code the grantor does not currently hold', { exceedingCount: exceeding.length })
    }
  }

  /**
   * NO CROSS-SCOPE EFFECT. A role's codes and project sheets reach EVERY member of it, so a delegated
   * admin may change them only while every current member is inside their own delegated scope — the
   * same audience the delegation routes let them appoint. Otherwise a delegated admin could raise the
   * access of people they may not manage (members a platform admin or another delegated admin
   * appointed). A platform admin is unbounded here, as on the delegation routes. A rename alone
   * changes nobody's access and is not refused. `query` is the transaction's inside a write, so the
   * scan runs under the role row lock: an appointment through the delegated arm (the delegation route
   * and rbac/role-assignment.ts take that row FOR SHARE) cannot commit until this write has. An
   * assignment that does not take the row — a platform administrator's, which reviews none of this
   * role's codes — is NOT held; landing between the scan and the commit, it has the same outcome as the
   * same platform administrator appointing right after this write.
   */
  async function assertRoleMembersWithinScope(caller: StockPrepMembersCaller, roleId: string, query: StockPrepMembersQueryFn): Promise<void> {
    if (!caller.delegated) return
    const members = await query('SELECT user_id FROM user_roles WHERE role_id = $1', [roleId])
    const memberIds = Array.from(new Set((members.rows as Array<{ user_id?: unknown }>).map((row) => String(row.user_id ?? '')).filter(Boolean)))
    if (memberIds.length === 0) return
    const inScope = await loadScopedUserIds(caller, memberIds, query)
    const outside = memberIds.filter((userId) => !inScope.has(userId))
    if (outside.length > 0) {
      throw new StockPrepMembersError(403, 'STOCK_PREP_CUSTOM_ROLE_MEMBERS_OUT_OF_SCOPE', 'this role has members outside your delegated scope; only a platform administrator may change what it grants', { outOfScopeCount: outside.length })
    }
  }

  /**
   * AT MOST 100 custom roles, in strict mode of the acting organization. Inside a write it runs under the advisory lock,
   * so creates are counted serially.
   */
  async function assertCustomRoleCapacity(query: StockPrepMembersQueryFn, authenticatedTenantId?: string): Promise<void> {
    const params: unknown[] = [`${STOCK_PREP_CUSTOM_ROLE_ID_PREFIX.replace(/_/g, '\\_')}%`]
    const existing = await query(
      `SELECT COUNT(*)::int AS c FROM roles WHERE id LIKE $1 ESCAPE '\\'${orgRoleCondition({ authenticatedTenantId }, 'id', params)}`,
      params,
    )
    const existingCount = Number((existing.rows as Array<{ c?: unknown }>)[0]?.c ?? 0)
    if (!Number.isFinite(existingCount) || existingCount >= STOCK_PREP_CUSTOM_ROLE_MAX) {
      throw new StockPrepMembersError(409, 'STOCK_PREP_CUSTOM_ROLE_LIMIT', `at most ${STOCK_PREP_CUSTOM_ROLE_MAX} custom roles`, { limit: STOCK_PREP_CUSTOM_ROLE_MAX })
    }
  }

  /**
   * One custom role's current name and codes; 404 when absent, in strict mode also when another organization made it;
   * 409 STOCK_PREP_CUSTOM_ROLE_HAS_PLATFORM_CODES
   * when it carries a code outside the selectable list (S1) — such a role is changed only on the
   * platform role editor, never here, whoever asks.
   */
  async function loadWritableCustomRole(
    query: StockPrepMembersQueryFn, roleId: string, caller: StockPrepMembersCaller, authenticatedTenantId?: string,
  ): Promise<{ name: string; codes: string[] }> {
    const params: unknown[] = [roleId]
    const org = orgRoleCondition({ authenticatedTenantId, isAdminRole: caller.isPlatformAdmin }, 'r.id', params)
    const result = await query(`${STOCK_PREP_MEMBERS_CUSTOM_ROLE_STATE_SQL}${org}`, params)
    const row = (result.rows as Array<{ id?: unknown; name?: unknown; permissions?: unknown }>)[0]
    if (!row) {
      throw new StockPrepMembersError(404, 'STOCK_PREP_CUSTOM_ROLE_NOT_FOUND', 'custom role not found', { field: 'roleId' })
    }
    const codes = stringList(row.permissions)
    const foreign = stockPrepForeignRoleCodes(codes)
    if (foreign.length > 0) {
      throw new StockPrepMembersError(409, 'STOCK_PREP_CUSTOM_ROLE_HAS_PLATFORM_CODES', 'this role carries permissions outside the stock-prep custom-role list; only a platform administrator can change it, on the platform role editor', { foreignCodeCount: foreign.length })
    }
    return { name: typeof row.name === 'string' ? row.name : '', codes }
  }

  async function assertCustomRoleOfOrg(roleId: string, caller: StockPrepMembersCaller, authenticatedTenantId?: string): Promise<void> {
    const params: unknown[] = [roleId]
    const org = orgRoleCondition({ authenticatedTenantId, isAdminRole: caller.isPlatformAdmin }, 'r.id', params)
    const found = await deps.query(`SELECT r.id FROM roles r WHERE r.id = $1${org}`, params)
    if (found.rows.length === 0) throw new StockPrepMembersError(404, 'STOCK_PREP_CUSTOM_ROLE_NOT_FOUND', 'custom role not found', { field: 'roleId' })
  }

  async function assertSheetsWritable(
    caller: StockPrepMembersCaller, sheetIds: string[], authenticatedTenantId?: string, txQuery?: StockPrepMembersQueryFn,
  ): Promise<void> {
    const writable = isMultiOrgStrict()
      ? await deps.resolveWritableSheetIds(caller.actorId, sheetIds, txQuery, authenticatedTenantId)
      : txQuery
        ? await deps.resolveWritableSheetIds(caller.actorId, sheetIds, txQuery)
        : await deps.resolveWritableSheetIds(caller.actorId, sheetIds)
    const refused = sheetIds.filter((sheetId) => !writable.has(sheetId))
    if (refused.length > 0) {
      throw new StockPrepMembersError(403, 'STOCK_PREP_CUSTOM_ROLE_SHEET_NOT_WRITABLE', 'a custom role may be given only project sheets the grantor can write', { notWritableCount: refused.length })
    }
  }

  async function assertCodesInCatalog(query: StockPrepMembersQueryFn, codes: readonly string[]): Promise<void> {
    if (codes.length === 0) return
    const known = await query('SELECT code FROM permissions WHERE code = ANY($1::text[])', [codes])
    const knownCodes = new Set((known.rows as Array<{ code?: unknown }>).map((row) => String(row.code ?? '')))
    const unknown = codes.filter((code) => !knownCodes.has(code))
    if (unknown.length > 0) {
      throw new StockPrepMembersError(400, 'UNKNOWN_PERMISSION_CODE', `${unknown.length} permission code(s) are not in the permissions catalog`, { unknownCount: unknown.length })
    }
  }

  function delegationMeta(caller: StockPrepMembersCaller): Record<string, unknown> {
    return {
      adminUserId: caller.actorId,
      delegated: caller.delegated,
      delegableNamespaces: caller.delegated ? [STOCK_PREP_MEMBERS_NAMESPACE] : [],
      source: AUDIT_SOURCE,
    }
  }

  async function runWrite<T>(fn: (query: StockPrepMembersQueryFn) => Promise<T>, options: { retryDeadlockOnce?: boolean } = {}): Promise<T> {
    try {
      return await deps.transaction(fn)
    } catch (error) {
      if (error instanceof StockPrepMembersError) throw error
      // A deadlock the server broke rolled THIS transaction back entirely (nothing written, every
      // lock released); a caller that opts in re-runs the whole transaction — every lock and every
      // check — exactly once. A second deadlock, and every other error, is answered below.
      if (options.retryDeadlockOnce && sqlStateOf(error) === DEADLOCK_SQLSTATE) {
        return runWrite(fn)
      }
      // A lock this write waited for longer than STOCK_PREP_MEMBERS_LOCK_TIMEOUT_MS (or a deadlock the
      // server broke): nothing was written; the caller may retry.
      if (LOCK_WAIT_SQLSTATES.has(sqlStateOf(error))) {
        throw membersBusyError()
      }
      // role_permissions is a recovery-authority table: a held recovery lease answers the uniform
      // retryable 409 (routes/roles.ts does the same).
      if (classifyRecoveryConflict(error) === 'recovery_conflict') {
        throw new StockPrepMembersError(409, RECOVERY_CONFLICT_HTTP_CODE, RECOVERY_CONFLICT_HTTP_MESSAGE, { retryable: true })
      }
      throw error
    }
  }

  /**
   * A write transaction that first takes the locks (STOCK_PREP_MEMBERS_* lock SQL, in that order:
   * the role row — or, for a create, the advisory lock — then the grantor's namespace-admission lock,
   * authority rows and grants on the named sheets), then re-resolves the caller FRESH on the transaction's
   * own connection, and only then runs `fn` with that caller. `fn` must decide on `query` only.
   */
  async function runLockedWrite<T>(
    actorId: string,
    target: LockedWriteTarget,
    fn: (query: StockPrepMembersQueryFn, caller: StockPrepMembersCaller) => Promise<T>,
    options: { retryDeadlockOnce?: boolean } = {},
  ): Promise<T> {
    return runWrite(async (query) => {
      await query(STOCK_PREP_MEMBERS_LOCK_TIMEOUT_SQL, [String(STOCK_PREP_MEMBERS_LOCK_TIMEOUT_MS)])
      if (target.kind === 'create') {
        await query(STOCK_PREP_MEMBERS_ADVISORY_LOCK_SQL, [...STOCK_PREP_MEMBERS_ADVISORY_LOCK_KEY])
      } else {
        const locked = await query(STOCK_PREP_MEMBERS_ROLE_ROW_LOCK_SQL, [target.roleId])
        if ((locked.rows as unknown[]).length === 0) {
          throw new StockPrepMembersError(404, 'STOCK_PREP_CUSTOM_ROLE_NOT_FOUND', 'custom role not found', { field: 'roleId' })
        }
      }
      await lockNamespaceAdmissionReads({ query }, actorId)
      for (const sql of STOCK_PREP_MEMBERS_GRANTOR_LOCK_SQL) await query(sql, [actorId])
      if (target.kind === 'role' && target.sheetIds && target.sheetIds.length > 0) {
        await query(STOCK_PREP_MEMBERS_GRANTOR_SHEET_LOCK_SQL, [actorId, [...target.sheetIds]])
      }
      const caller = await resolveCaller(actorId, query)
      return fn(query, caller)
    }, options)
  }

  async function invalidateRoleMembers(roleId: string): Promise<void> {
    try {
      const members = await deps.query('SELECT user_id FROM user_roles WHERE role_id = $1', [roleId])
      for (const row of members.rows as Array<{ user_id?: unknown }>) {
        const userId = typeof row.user_id === 'string' ? row.user_id : ''
        if (userId) deps.invalidateUserPerms(userId)
      }
    } catch {
      // Post-commit and best-effort (routes/roles.ts settlePostCommitEffect): the write landed; the
      // permission memo expires on its own TTL.
    }
  }

  async function loadNamespaceRoles(caller: StockPrepMembersCaller, authenticatedTenantId?: string): Promise<RoleRow[]> {
    const params: unknown[] = [STOCK_PREP_MEMBERS_NAMESPACE, `${STOCK_PREP_MEMBERS_NAMESPACE}\\_%`]
    const result = await deps.query(
      `SELECT r.id, r.name,
              COALESCE(array_remove(array_agg(DISTINCT rp.permission_code), NULL), ARRAY[]::text[]) AS permissions
         FROM roles r
         LEFT JOIN role_permissions rp ON rp.role_id = r.id
        WHERE r.id = $1 OR r.id LIKE $2 ESCAPE '\\'${orgRoleCondition({ authenticatedTenantId, isAdminRole: caller.isPlatformAdmin }, 'r.id', params)}
        GROUP BY r.id, r.name
        ORDER BY r.id ASC`,
      params,
    )
    return (result.rows as Array<{ id?: unknown; name?: unknown; permissions?: unknown }>)
      .filter((row) => typeof row.id === 'string' && roleIdMatchesNamespace(row.id, STOCK_PREP_MEMBERS_NAMESPACE))
      .map((row) => ({ id: row.id as string, name: typeof row.name === 'string' ? row.name : '', permissions: stringList(row.permissions) }))
  }

  async function loadScopedUserIds(caller: StockPrepMembersCaller, userIds: string[], query: StockPrepMembersQueryFn = deps.query): Promise<Set<string>> {
    if (caller.isPlatformAdmin) return new Set(userIds)
    if (userIds.length === 0) return new Set()
    const result = await query(STOCK_PREP_MEMBERS_SCOPED_USERS_SQL, [caller.actorId, STOCK_PREP_MEMBERS_NAMESPACE, userIds])
    return new Set((result.rows as Array<{ user_id?: unknown }>).map((row) => String(row.user_id ?? '')).filter(Boolean))
  }

  function auditEntryProjection(row: Record<string, unknown>): Record<string, unknown> {
    let meta: Record<string, unknown> = {}
    const raw = row.action_details
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) meta = raw as Record<string, unknown>
    else if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>
      } catch {
        meta = {}
      }
    }
    const pick = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null)
    const resourceType = pick(row.resource_type)
    const resourceId = pick(row.resource_id) ?? ''
    const sep = resourceId.lastIndexOf(':')
    return {
      at: row.created_at instanceof Date ? row.created_at.toISOString() : pick(row.created_at),
      action: pick(row.action),
      resourceType,
      actorId: pick(meta.adminUserId),
      userId: pick(meta.userId) ?? (resourceType === 'user-role' || resourceType === 'user-namespace-admission' ? (sep > 0 ? resourceId.slice(0, sep) : null) : null),
      roleId: pick(meta.roleId) ?? (resourceType === 'role' ? resourceId || null : null),
      namespace: pick(meta.namespace),
      sheetId: pick(meta.sheetId),
      enabled: typeof meta.enabled === 'boolean' ? meta.enabled : null,
      delegated: typeof meta.delegated === 'boolean' ? meta.delegated : null,
    }
  }

  /** In strict mode the entries about a role another organization made, or about a person at home elsewhere, are left out. */
  async function loadAudit(caller: StockPrepMembersCaller, authenticatedTenantId?: string): Promise<{ available: boolean; entries: Array<Record<string, unknown>> }> {
    try {
      const params: unknown[] = [
        STOCK_PREP_MEMBERS_NAMESPACE,
        `${STOCK_PREP_MEMBERS_NAMESPACE}\\_%`,
        `%:${STOCK_PREP_MEMBERS_NAMESPACE}\\_%`,
        `%:${STOCK_PREP_MEMBERS_NAMESPACE}`,
        STOCK_PREP_MEMBERS_AUDIT_LIMIT,
      ]
      const ofRole = orgRoleCondition({ authenticatedTenantId, isAdminRole: caller.isPlatformAdmin }, "substring(resource_id from '[^:]*$')", params)
      const result = await deps.query(
        `SELECT id, created_at, action, resource_type, resource_id, action_details
           FROM audit_logs
          WHERE ${ofRole && '('}(resource_type = 'role' AND (resource_id = $1 OR resource_id LIKE $2 ESCAPE '\\'))
             OR (resource_type = 'user-role' AND (resource_id LIKE $3 ESCAPE '\\' OR resource_id LIKE $4))
             OR (resource_type = 'user-namespace-admission' AND resource_id LIKE $4)${ofRole && `)${ofRole}
            AND (resource_type = 'role' OR ${atHomeSql("regexp_replace(resource_id, ':[^:]*$', '')", `$${params.length}::text`)})`}
          ORDER BY created_at DESC
          LIMIT $5`,
        params,
      )
      return { available: true, entries: (result.rows as Array<Record<string, unknown>>).map(auditEntryProjection) }
    } catch {
      // A read-only section of the page: an unreadable audit table degrades to "unavailable" rather
      // than taking the member list down with it. Nothing is written on this path.
      return { available: false, entries: [] }
    }
  }

  return {
    async describe({ actorId, authenticatedTenantId }) {
      assertEnabled()
      const caller = await resolveCaller(actorId)
      const grantableCodes = await grantorSelectableCodes(caller)
      const roles = await loadNamespaceRoles(caller, authenticatedTenantId)
      const roleIds = roles.map((role) => role.id)
      const memberParams: unknown[] = [STOCK_PREP_MEMBERS_NAMESPACE, roleIds]
      const membersResult = roleIds.length === 0
        ? { rows: [] as unknown[] }
        : await deps.query(
          `SELECT ur.role_id, u.id AS user_id, u.name, u.email, u.username,
                  una.enabled AS admission_enabled
             FROM user_roles ur
             JOIN users u ON u.id = ur.user_id
             LEFT JOIN user_namespace_admissions una
               ON una.user_id = ur.user_id AND una.namespace = $1
            WHERE ur.role_id = ANY($2::text[])${orgRosterCondition({ authenticatedTenantId }, 'u.id', memberParams)}
            ORDER BY ur.role_id ASC, u.name ASC NULLS LAST, u.id ASC`,
          memberParams,
        )
      const memberRows = membersResult.rows as MemberRow[]
      const audit = await loadAudit(caller, authenticatedTenantId)
      const auditUserIds = audit.entries.map((entry) => entry.userId).filter((id): id is string => typeof id === 'string')
      const inScope = await loadScopedUserIds(caller, Array.from(new Set([...memberRows.map((row) => row.user_id), ...auditUserIds])))

      const customRoleIds = roles.filter((role) => STOCK_PREP_CUSTOM_ROLE_ID_PATTERN.test(role.id)).map((role) => role.id)
      const sheetsByRole = new Map<string, string[]>()
      if (customRoleIds.length > 0) {
        const sheetRows = await deps.query(
          `SELECT subject_id AS role_id, sheet_id
             FROM spreadsheet_permissions
            WHERE subject_type = 'role' AND subject_id = ANY($1::text[]) AND perm_code = 'spreadsheet:write'
            ORDER BY sheet_id ASC`,
          [customRoleIds],
        )
        for (const row of sheetRows.rows as Array<{ role_id?: unknown; sheet_id?: unknown }>) {
          const roleId = String(row.role_id ?? '')
          const sheetId = String(row.sheet_id ?? '')
          if (!roleId || !sheetId) continue
          const list = sheetsByRole.get(roleId) ?? []
          list.push(sheetId)
          sheetsByRole.set(roleId, list)
        }
      }
      const auditSheetIds = audit.entries.map((entry) => entry.sheetId).filter((id): id is string => typeof id === 'string')
      const allSheetIds = Array.from(new Set([...Array.from(sheetsByRole.values()).flat(), ...auditSheetIds]))
      const readableSheets = allSheetIds.length === 0 ? new Set<string>()
        : isMultiOrgStrict()
          ? await deps.resolveReadableSheetIds(caller.actorId, allSheetIds, authenticatedTenantId)
          : await deps.resolveReadableSheetIds(caller.actorId, allSheetIds)

      const roleView = (role: RoleRow | null, id: string, kind: 'builtin' | 'custom' | 'other') => {
        const members = memberRows.filter((row) => row.role_id === id)
        const visible = members.filter((row) => inScope.has(row.user_id))
        const stockPrepCodes = role ? role.permissions.filter((code) => code.startsWith(`${STOCK_PREP_MEMBERS_NAMESPACE}:`)).sort() : []
        const sheetIds = sheetsByRole.get(id) ?? []
        // S1: a role carrying any code this page may not hand out is LOCKED — not appointable, not
        // editable — so neither the page nor its appoint control passes that code on. The main
        // administrator is never appointable here anyway (ADR §11.7, last bullet).
        const foreignCodeCount = role && id !== STOCK_PREP_DELEGATED_ADMIN_ROLE_ID ? stockPrepForeignRoleCodes(role.permissions).length : 0
        const locked = foreignCodeCount > 0
        return {
          id,
          kind,
          installed: role !== null,
          name: role ? role.name : null,
          permissionCodes: stockPrepCodes,
          otherCodeCount: role ? role.permissions.length - stockPrepCodes.length : 0,
          foreignCodeCount,
          locked,
          editable: kind === 'custom' && !locked,
          appointable: role !== null && kind !== 'other' && id !== STOCK_PREP_DELEGATED_ADMIN_ROLE_ID && !locked,
          members: visible.map((row) => ({
            userId: row.user_id,
            name: row.name ?? null,
            email: row.email ?? null,
            username: row.username ?? null,
            admitted: row.admission_enabled === true,
          })),
          outOfScopeMemberCount: members.length - visible.length,
          ...(kind === 'custom'
            ? {
                sheetIds: sheetIds.filter((sheetId) => readableSheets.has(sheetId)),
                otherSheetCount: sheetIds.filter((sheetId) => !readableSheets.has(sheetId)).length,
              }
            : {}),
        }
      }

      const byId = new Map(roles.map((role) => [role.id, role]))
      const builtInRoles = (STOCK_PREP_BUILTIN_ROLE_IDS as readonly string[]).map((id) => roleView(byId.get(id) ?? null, id, 'builtin'))
      const customRoles = customRoleIds.map((id) => roleView(byId.get(id) ?? null, id, 'custom'))
      const otherRoles = roles
        .filter((role) => !(STOCK_PREP_BUILTIN_ROLE_IDS as readonly string[]).includes(role.id) && !STOCK_PREP_CUSTOM_ROLE_ID_PATTERN.test(role.id))
        .map((role) => roleView(role, role.id, 'other'))
      // S7: the audit section exposes no more than the role views do. A delegated admin sees an
      // entry's user only when that user is in their scope (else the entry is dropped), its actor
      // only when the actor is themself or a member the role views already show (else null), and its
      // sheet only when they can read that sheet (else null) — the role view's otherSheetCount rule.
      const visibleUserIds = new Set<string>([caller.actorId])
      for (const view of [...builtInRoles, ...customRoles, ...otherRoles]) {
        for (const member of view.members) visibleUserIds.add(member.userId)
      }
      const auditEntries = audit.entries
        .filter((entry) => typeof entry.userId !== 'string' || inScope.has(entry.userId))
        .map((entry) => ({
          ...entry,
          actorId: caller.isPlatformAdmin || (typeof entry.actorId === 'string' && visibleUserIds.has(entry.actorId)) ? entry.actorId : null,
          sheetId: typeof entry.sheetId === 'string' && readableSheets.has(entry.sheetId) ? entry.sheetId : null,
        }))
      return {
        enabled: true,
        actor: {
          isPlatformAdmin: caller.isPlatformAdmin,
          delegated: caller.delegated,
          scopeConfigured: true,
        },
        grantableCodes,
        selectableCodes: [...STOCK_PREP_CUSTOM_ROLE_SELECTABLE_CODES],
        builtInRoles,
        customRoles,
        otherRoles,
        audit: {
          available: audit.available,
          entries: auditEntries,
        },
      }
    },

    async createCustomRole({ actorId, authenticatedTenantId, name, permissionCodes }) {
      assertEnabled()
      const roleName = normalizeStockPrepCustomRoleName(name)
      const codes = normalizeStockPrepCustomRoleCodes(permissionCodes)
      const precheck = await resolveCaller(actorId)
      if (isMultiOrgStrict() && !authenticatedTenantId) throw withoutOrganizationError()
      await assertCodesWithinGrantor(precheck, codes)
      await assertCustomRoleCapacity(deps.query, authenticatedTenantId)
      // The generated ids run the role-id fence BEFORE any transaction opens.
      const candidates = Array.from({ length: CUSTOM_ROLE_ID_ATTEMPTS }, () => assertStockPrepCustomRoleIdWritable(`${STOCK_PREP_CUSTOM_ROLE_ID_PREFIX}${randomSuffix()}`))
      const { caller, roleId } = await runLockedWrite(precheck.actorId, { kind: 'create' }, async (query, lockedCaller) => {
        // Decided again under the locks, on the transaction's connection: the grantor's codes and the cap.
        await assertCodesWithinGrantor(lockedCaller, codes, query)
        await assertCustomRoleCapacity(query, authenticatedTenantId)
        await assertCodesInCatalog(query, codes)
        for (const candidate of candidates) {
          const row = await query('INSERT INTO roles (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id', [candidate, roleName])
          if ((row.rows as unknown[]).length === 0) continue
          // Whose role it is: stored with the role, also while nobody asks for it.
          const stored = await storeRoleHomeOrg(query, candidate, authenticatedTenantId ?? null, lockedCaller.actorId)
          if (!stored && isMultiOrgStrict()) throw withoutOrganizationError()
          for (const code of codes) {
            await query('INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, $2) ON CONFLICT DO NOTHING', [candidate, code])
          }
          return { caller: lockedCaller, roleId: candidate }
        }
        throw new StockPrepMembersError(503, 'STOCK_PREP_CUSTOM_ROLE_ID_EXHAUSTED', 'could not allocate a custom role id; retry')
      })
      await deps.auditLog({
        actorId: caller.actorId,
        actorType: 'user',
        action: 'create',
        resourceType: 'role',
        resourceId: roleId,
        meta: { ...delegationMeta(caller), roleId, name: roleName, permissions: codes },
      })
      return { roleId, name: roleName, permissionCodes: codes }
    },

    async updateCustomRole({ actorId, authenticatedTenantId, roleId, name, permissionCodes, expectedPermissionCodes }) {
      assertEnabled()
      const id = assertStockPrepCustomRoleIdWritable(roleId)
      const nextName = name === undefined ? undefined : normalizeStockPrepCustomRoleName(name)
      const nextCodes = permissionCodes === undefined ? undefined : normalizeStockPrepCustomRoleCodes(permissionCodes)
      const expectedCodes = nextCodes === undefined ? undefined : normalizeExpectedRoleCodes(expectedPermissionCodes)
      if (nextName === undefined && nextCodes === undefined) {
        throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_PATCH_EMPTY', 'name or permissionCodes is required')
      }
      const precheck = await resolveCaller(actorId)
      if (nextCodes !== undefined) await assertCodesWithinGrantor(precheck, nextCodes)
      // Before anything the role answers for itself: another organization's is an unknown one.
      if (isMultiOrgStrict()) await assertCustomRoleOfOrg(id, precheck, authenticatedTenantId)
      if (nextCodes !== undefined) await assertRoleMembersWithinScope(precheck, id, deps.query)
      const outcome = await runLockedWrite(precheck.actorId, { kind: 'role', roleId: id }, async (query, caller) => {
        // Read AFTER the role row lock was granted: the committed state, not a pre-wait snapshot.
        const current = await loadWritableCustomRole(query, id, caller, authenticatedTenantId)
        let added: string[] = []
        let removed: string[] = []
        let after: string[] = []
        if (nextCodes !== undefined) {
          // Decided again under the locks, on the transaction's connection: the grantor's codes and
          // every member's scope.
          await assertRoleMembersWithinScope(caller, id, query)
          // ONLY `stock-prep:*` rows are this port's to change (a role with any other row was refused
          // by loadWritableCustomRole above; the filter stays as a second fence).
          const currentStockPrep = current.codes.filter((code) => code.startsWith(`${STOCK_PREP_MEMBERS_NAMESPACE}:`))
          const currentSet = new Set(currentStockPrep)
          if (!expectedCodes || expectedCodes.size !== currentSet.size || currentStockPrep.some((code) => !expectedCodes.has(code))) {
            throw new StockPrepMembersError(409, 'STOCK_PREP_CUSTOM_ROLE_PERMISSIONS_CONFLICT', 'Role permissions changed. Reload before saving.')
          }
          await assertCodesWithinGrantor(caller, [...new Set([...currentStockPrep, ...nextCodes])], query)
          await assertCodesInCatalog(query, nextCodes)
          added = nextCodes.filter((code) => !currentSet.has(code))
          removed = currentStockPrep.filter((code) => !nextCodes.includes(code))
          if (removed.length > 0) {
            await query('DELETE FROM role_permissions WHERE role_id = $1 AND permission_code = ANY($2::text[])', [id, removed])
          }
          for (const code of added) {
            await query('INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, code])
          }
          after = [...nextCodes]
        }
        const finalName = nextName ?? current.name
        await query('UPDATE roles SET name = $1, updated_at = now() WHERE id = $2', [finalName, id])
        return { caller, name: finalName, added, removed, after }
        // The one 40P01 left (two updates on different roles whose grantors hold each other's role; see
        // lock 2): re-run once. Nothing else runs in this transaction, so a re-run is the whole write.
      }, { retryDeadlockOnce: true })
      if (outcome.added.length > 0 || outcome.removed.length > 0) await invalidateRoleMembers(id)
      await deps.auditLog({
        actorId: outcome.caller.actorId,
        actorType: 'user',
        action: 'update',
        resourceType: 'role',
        resourceId: id,
        meta: {
          ...delegationMeta(outcome.caller),
          roleId: id,
          name: outcome.name,
          ...(nextCodes !== undefined ? { permissions: outcome.after, permissionsAdded: outcome.added, permissionsRemoved: outcome.removed } : {}),
        },
      })
      return {
        roleId: id,
        name: outcome.name,
        ...(nextCodes !== undefined ? { permissionCodes: outcome.after, added: outcome.added, removed: outcome.removed } : {}),
      }
    },

    async grantCustomRoleProjectSheets({ actorId, authenticatedTenantId, roleId, resolveTargets }) {
      assertEnabled()
      const id = assertStockPrepCustomRoleIdWritable(roleId)
      if (typeof resolveTargets !== 'function') {
        throw new StockPrepMembersError(500, 'STOCK_PREP_MEMBERS_INTERNAL', 'grant targets resolver is required')
      }
      const precheck = await resolveCaller(actorId)
      await loadWritableCustomRole(deps.query, id, precheck, authenticatedTenantId)
      await assertRoleMembersWithinScope(precheck, id, deps.query)
      const targets = await resolveTargets()
      if (!Array.isArray(targets) || targets.length === 0 || targets.length > STOCK_PREP_CUSTOM_ROLE_MAX_SHEETS_PER_CALL) {
        throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_SHEETS_INVALID', `1-${STOCK_PREP_CUSTOM_ROLE_MAX_SHEETS_PER_CALL} project sheets per call`, { field: 'projectNos' })
      }
      const seen = new Set<string>()
      for (const target of targets) {
        const sheetId = target && typeof target.sheetId === 'string' ? target.sheetId : ''
        if (!SHEET_ID_PATTERN.test(sheetId) || typeof target.grant !== 'function' || seen.has(sheetId)) {
          throw new StockPrepMembersError(400, 'STOCK_PREP_CUSTOM_ROLE_SHEETS_INVALID', 'every project sheet must be a distinct sheet handle', { field: 'projectNos' })
        }
        seen.add(sheetId)
      }
      // INVARIANT 1, table half: every sheet must be one the GRANTOR can fully write, decided by the
      // grid's own capability resolver. Refused as a whole, before any grant.
      const sheetIds = Array.from(seen)
      await assertSheetsWritable(precheck, sheetIds, authenticatedTenantId)
      return withGrantSlot(STOCK_PREP_MEMBERS_LOCK_TIMEOUT_MS, async () => {
        // Every G1 call that LANDED, in order — audited below whether or not a later one fails.
        const landed: Array<{ sheetId: string; granted: boolean }> = []
        const decided: { caller: StockPrepMembersCaller | null } = { caller: null }
        try {
          await runLockedWrite(precheck.actorId, { kind: 'role', roleId: id, sheetIds }, async (query, caller) => {
            decided.caller = caller
            // Decided again under the locks, on the transaction's connection: the role, every
            // member's scope, the sheets. The G1 calls then run while those locks are held — the
            // role row (no delegated appointment to it can land), the grantor's rows and their
            // EXISTING grant rows on these sheets (no delete of them can land; an insert-only
            // downgrade is not held off — see the header) — each bounded.
            await loadWritableCustomRole(query, id, caller, authenticatedTenantId)
            await assertRoleMembersWithinScope(caller, id, query)
            await assertSheetsWritable(caller, sheetIds, authenticatedTenantId, query)
            const deadline = Date.now() + grantBudgetMs
            const checkBudget = () => {
              const remaining = deadline - Date.now()
              if (remaining <= 0) throw membersBusyError()
              return Math.min(remaining, STOCK_PREP_MEMBERS_LOCK_TIMEOUT_MS)
            }
            for (const target of targets) {
              const outcome = await deps.boundGrantLockWaits(checkBudget(), () => target.grant(checkBudget))
              landed.push({ sheetId: target.sheetId, granted: Boolean(outcome && outcome.granted === true) })
            }
          })
        } finally {
          // Audited per LANDED call — a later sheet's failure (or the budget) cannot leave an earlier
          // grant unrecorded — and only after this transaction has ended, so no audit write holds a
          // second pool connection while the locks are held. The plugin's own audit row is written
          // inside `grant()` and is best-effort there, so it cannot prevent this one.
          const caller = decided.caller
          if (caller) {
            for (const entry of landed) {
              await deps.auditLog({
                actorId: caller.actorId,
                actorType: 'user',
                action: 'grant',
                resourceType: 'role',
                resourceId: id,
                meta: { ...delegationMeta(caller), roleId: id, sheetId: entry.sheetId, permission: 'spreadsheet:write', granted: entry.granted },
              })
            }
          }
        }
        return { roleId: id, sheets: landed }
      })
    },
  }
}
