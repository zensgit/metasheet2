/**
 * Canonical Org MVP — B2 (local departments/accounts/memberships CRUD), MVP sequencing plan §1
 * row B2, design lock §5.2-5.4 (`local-directory-provider-canonical-org-anchor-development-plan-
 * 20260709.md`).
 *
 * CRUD for `directory_departments` / `directory_accounts` / `directory_account_departments` rows
 * under the ONE `provider='local'` integration the B1 anchor get-or-create anchors (imported, not
 * reimplemented — `directory-sync.ts` is edited nowhere by this file). Since W1-6 every writer here
 * runs that get-or-create INSIDE its own transaction (`withLocalAnchorTransaction`).
 *
 * Owner design fixes this module honors (do NOT reintroduce what they ruled out):
 *   - a local department's manager/head is NEVER written into `raw` here — `raw` on a local
 *     department/account carries provenance only (`{source:'local', ...}`); the normalized
 *     manager relation is B3's scope, not this file's.
 *   - archive-not-delete: departments and accounts are deactivated (`is_active=false`), never
 *     `DELETE`d, so history is preserved. Archiving an already-archived row is a no-op success.
 *   - `is_primary` on a membership is always an EXPLICIT write (`addLocalMembership` /
 *     `switchLocalPrimaryDepartment`), never inferred from array order.
 *   - a local account is linked to its platform user via `directory_account_links` only — no
 *     `user_external_identities` row is ever written for `provider='local'` (local users
 *     authenticate through the normal local login/session path).
 *
 * Every exported function takes `orgId` as an explicit, required parameter supplied by the
 * caller (the route layer resolves it from server-side context, never from a request body) —
 * this module does not default it, so a caller cannot accidentally fall through to some
 * ambient org.
 */

import * as crypto from 'crypto'
import { AccountLinkRefusedError } from '../auth/account-link-refusal'
import { transaction } from '../auth/user-access-transaction'
import { query } from '../db/pg'
import {
  // W1-6: the anchor get-or-create runs INSIDE each writer's own transaction (see
  // `withLocalAnchorTransaction` below); its audit is emitted only after that transaction commits.
  getOrCreateLocalIntegrationInTransaction,
  emitLocalIntegrationAnchorAudit,
  type DirectoryIntegrationSummary,
  type LocalIntegrationAnchorResult,
  // W4-PRE-1b: shared membership-write internals, imported (not reimplemented — see this
  // file's own header comment) from directory-sync.ts — same convention the anchor helpers
  // above already follow.
  upsertActiveUserOrgMembership,
  deactivateUserOrgMembershipIfNoOtherActiveBinding,
} from './directory-sync'
import { isHomeOrgElsewhere, refusingOutsideHome } from '../org/home-org'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import {
  declareUsersForAccessGraphWrite,
  lockUsersForAccessGraphWrite,
  supersedeDeprovisionEvidenceForAccessGraphWrite,
} from './access-graph-mutex'
import { readOrgMembershipHistory, type OrgMembershipHistoryClient } from './org-membership-history'
import { activeMembers, actorQuery } from '../employee-directory/members'

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : String(value ?? '').trim()
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
}

export class LocalDirectoryValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LocalDirectoryValidationError'
  }
}

export class LocalDirectoryNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LocalDirectoryNotFoundError'
  }
}

export class LocalDirectoryConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LocalDirectoryConflictError'
  }
}

/**
 * Slice C (#6079): `createLocalAccount({ refuseMembershipHistory: true })` refused because the user
 * already has a `user_orgs` row in the org (active or deactivated) or applied deprovision evidence
 * (see org-membership-history.ts). The route answers it as 409
 * `DIRECTORY_LOCAL_ORG_MEMBERSHIP_HISTORY`. A subclass of the conflict error so that any handler
 * that only knows the base class still answers 409.
 *
 * The message is ONE fixed sentence (English, then Chinese) for all three causes — an active row
 * (nothing to do: already a member), a deactivated row (with or without evidence) and applied
 * deprovision evidence — and deliberately does not say which one applied: no ids, no per-user facts.
 * The admin panel tells the causes apart from the read-only member-admission `organizations` payload
 * (`active` for an active row, `hasAnyRow` / `deprovisionApplied` for history and evidence).
 */
const LOCAL_ACCOUNT_MEMBERSHIP_HISTORY_MESSAGE =
  'This user already has a membership record in the target organization, or an open deprovision record, '
  + 'so this endpoint cannot add them directly. An active membership needs no action; a deactivated '
  + 'membership or a deprovision record must be handled through the directory management / deprovision '
  + 'evidence process. '
  + '该账号在目标组织已有归属记录，或有未结的离职记录，本接口不能直接加入；活跃归属无需处理，'
  + '停用归属或离职记录请按目录管理 / 离职证据流程处理。'

export class LocalDirectoryMembershipHistoryError extends LocalDirectoryConflictError {
  constructor() {
    super(LOCAL_ACCOUNT_MEMBERSHIP_HISTORY_MESSAGE)
    this.name = 'LocalDirectoryMembershipHistoryError'
  }
}

const MAX_NAME_LENGTH = 200

type LocalDirectoryTransactionClient = Parameters<Parameters<typeof transaction>[0]>[0]

// Private sentinel: a writer that finds nothing to act on (→ the route's 404) throws this inside the
// transaction so the anchor that transaction may have just created or revived rolls back with it.
const NOTHING_FOUND_ROLLBACK: unique symbol = Symbol('local-directory:nothing-found-rollback')

/**
 * W1-6 (owner ruling 2026-10-10, "锚点进事务"): every local-directory writer runs here. The org's
 * `provider='local'` anchor is got-or-created as the FIRST work of the SAME transaction that writes
 * the department / account / link / membership rows, so:
 *   - any failure inside `work` (a 404/409/400 thrown by the writer, a constraint violation, a DB
 *     fault) rolls the anchor back too — no bare anchor is ever left behind;
 *   - a writer that finds nothing (`work` returns null → the route's 404) also rolls back, through
 *     the private sentinel, so a PATCH/archive of a missing id leaves no anchor either;
 *   - the bootstrap / reactivation audit is written only after COMMIT (`emitLocalIntegrationAnchorAudit`),
 *     never for an anchor that was rolled back.
 *
 * `SET TRANSACTION ISOLATION LEVEL READ COMMITTED` is the transaction's first statement (Postgres
 * rejects it after any query). Two things here rely on READ COMMITTED: the anchor's own race
 * recovery (a second first-caller's `INSERT … ON CONFLICT DO NOTHING` waits on the first caller's
 * row, then re-selects the committed winner in a fresh snapshot — under REPEATABLE READ that INSERT
 * would instead raise a serialization failure), and PB4-3's reparent cycle walk in
 * `updateLocalDepartment`. Production's default is already RC; this pins it against a changed
 * `default_transaction_isolation`.
 *
 * Lock order: the anchor work comes before every other lock any writer takes (users, accounts,
 * departments), so two writers for the same org that both need to create the anchor queue on the
 * anchor's unique index before either holds anything else — they cannot deadlock on it.
 *
 * `existingProfileIntegrationId` is set only by account archive for a local member profile. That
 * path share-locks the integration the account already belongs to, including a disabled one, and
 * does not bootstrap or reactivate it. Every other caller leaves it unset.
 */
async function withLocalAnchorTransaction<T>(
  orgId: string,
  work: (
    client: LocalDirectoryTransactionClient,
    integration: Pick<DirectoryIntegrationSummary, 'id'>,
  ) => Promise<T>,
  /** The accounts whose facts `work` writes: declared before the anchor work and every other lock. */
  declaredUserIds: readonly string[] = [],
  existingProfileIntegrationId?: string,
): Promise<T> {
  let anchor: LocalIntegrationAnchorResult | null = null
  let value: T
  try {
    value = await transaction(async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      if (declaredUserIds.length > 0) await declareUsersForAccessGraphWrite(client, declaredUserIds)
      let integration: Pick<DirectoryIntegrationSummary, 'id'>
      if (existingProfileIntegrationId) {
        const locked = await client.query(
          `SELECT id
             FROM directory_integrations
            WHERE id = $1::uuid AND org_id = $2 AND provider = 'local'
            FOR SHARE`,
          [existingProfileIntegrationId, orgId],
        )
        const id = (locked.rows[0] as { id?: string } | undefined)?.id
        if (!id) throw NOTHING_FOUND_ROLLBACK
        integration = { id }
      } else {
        anchor = await getOrCreateLocalIntegrationInTransaction(client, orgId)
        integration = anchor.integration
      }
      const result = await work(client, integration)
      if (result === null) throw NOTHING_FOUND_ROLLBACK
      return result
    })
  } catch (error) {
    if (error === NOTHING_FOUND_ROLLBACK) return null as T
    throw error
  }
  if (anchor) await emitLocalIntegrationAnchorAudit(anchor)
  return value
}

// ---------------------------------------------------------------------------------------------
// Departments
// ---------------------------------------------------------------------------------------------

export interface LocalDepartmentSummary {
  id: string
  integrationId: string
  externalDepartmentId: string
  /** The PARENT department's `directory_departments.id` (resolved from its external key), or null for a root department. */
  parentDepartmentId: string | null
  name: string
  orderIndex: number
  isActive: boolean
  createdAt: string
  updatedAt: string
}

interface LocalDepartmentRow {
  id: string
  integration_id: string
  external_department_id: string
  external_parent_department_id: string | null
  name: string
  order_index: number
  is_active: boolean
  created_at: string
  updated_at: string
  parent_id: string | null
}

// Resolves the parent's `id` (not just its key) via a self-join on the department's own key
// space — `directory_departments` stores `external_parent_department_id` as the PARENT's
// `external_department_id`, matching the DingTalk-sync convention (see directory-sync.ts /
// admin-users.ts department-tree queries), not the parent row's uuid PK.
const LOCAL_DEPARTMENT_SELECT = `
  SELECT d.id, d.integration_id, d.external_department_id, d.external_parent_department_id,
         d.name, d.order_index, d.is_active, d.created_at, d.updated_at, p.id AS parent_id
    FROM directory_departments d
    LEFT JOIN directory_departments p
      ON p.integration_id = d.integration_id AND p.external_department_id = d.external_parent_department_id
`

async function loadLocalDepartment(
  client: LocalDirectoryTransactionClient,
  integrationId: string,
  departmentId: string,
): Promise<LocalDepartmentRow | null> {
  const result = await client.query(
    `${LOCAL_DEPARTMENT_SELECT} WHERE d.id = $1 AND d.integration_id = $2 AND d.provider = 'local'`,
    [departmentId, integrationId],
  )
  return (result.rows[0] as LocalDepartmentRow | undefined) ?? null
}

function summarizeLocalDepartment(row: LocalDepartmentRow): LocalDepartmentSummary {
  return {
    id: row.id,
    integrationId: row.integration_id,
    externalDepartmentId: row.external_department_id,
    parentDepartmentId: row.parent_id ?? null,
    name: row.name,
    orderIndex: row.order_index,
    isActive: row.is_active,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  }
}

export interface CreateLocalDepartmentInput {
  orgId: string
  name: string
  parentDepartmentId?: string | null
  orderIndex?: number
}

export async function createLocalDepartment(input: CreateLocalDepartmentInput): Promise<LocalDepartmentSummary> {
  const name = normalizeText(input.name)
  if (!name) throw new LocalDirectoryValidationError('name is required')
  if (name.length > MAX_NAME_LENGTH) throw new LocalDirectoryValidationError(`name must be at most ${MAX_NAME_LENGTH} characters`)

  const orderIndex = Number.isFinite(input.orderIndex) ? Math.trunc(input.orderIndex as number) : 0
  // App-generated, immutable key — design lock §5.2: "the value should be immutable and
  // generated by the app, for example local:<uuid>".
  const externalDepartmentId = `local:${crypto.randomUUID()}`

  // PB4-2 (owner design lock, WRITE-POINT enforcement): the parent's archived/missing status is
  // classified inside the SAME transaction as the INSERT, under a `SELECT ... FOR UPDATE` row lock
  // on the parent — so a parent that is archived concurrently between check and insert cannot
  // slip a child under a read-only parent. A plain check-then-insert would be TOCTOU-vulnerable.
  // W1-6: the anchor is created in this same transaction, so a missing/archived parent leaves none.
  return await withLocalAnchorTransaction(input.orgId, async (client, integration) => {
    let parentExternalDepartmentId: string | null = null
    if (input.parentDepartmentId) {
      const parentRes = await client.query(
        `SELECT external_department_id, is_active FROM directory_departments
          WHERE id = $1 AND integration_id = $2 AND provider = 'local'
          FOR UPDATE`,
        [input.parentDepartmentId, integration.id],
      )
      const parent = parentRes.rows[0] as { external_department_id: string; is_active: boolean } | undefined
      if (!parent) throw new LocalDirectoryNotFoundError('parent department not found')
      if (!parent.is_active) throw new LocalDirectoryConflictError('parent department is archived (read-only)')
      parentExternalDepartmentId = parent.external_department_id
    }

    const inserted = await client.query(
      `INSERT INTO directory_departments (
         integration_id, provider, external_department_id, external_parent_department_id,
         name, order_index, is_active, raw, last_seen_at, created_at, updated_at
       )
       VALUES ($1, 'local', $2, $3, $4, $5, true, $6::jsonb, NOW(), NOW(), NOW())
       RETURNING id`,
      [
        integration.id,
        externalDepartmentId,
        parentExternalDepartmentId,
        name,
        orderIndex,
        // Provenance ONLY — manager is NEVER stored here (design lock §5.2 owner fix).
        JSON.stringify({ source: 'local', metadata: {} }),
      ],
    )

    const reloaded = await client.query(
      `${LOCAL_DEPARTMENT_SELECT} WHERE d.id = $1 AND d.integration_id = $2 AND d.provider = 'local'`,
      [(inserted.rows[0] as { id: string }).id, integration.id],
    )
    const created = reloaded.rows[0] as LocalDepartmentRow | undefined
    if (!created) throw new Error('local department created but reload failed')
    return summarizeLocalDepartment(created)
  })
}

export interface UpdateLocalDepartmentInput {
  name?: string
  /** `undefined` = leave unchanged; `null` = clear (make root); a string = reparent. */
  parentDepartmentId?: string | null
  orderIndex?: number
}

export async function updateLocalDepartment(
  orgId: string,
  departmentId: string,
  input: UpdateLocalDepartmentInput,
): Promise<LocalDepartmentSummary | null> {
  // Pure input validation (no DB read needed) stays before the transaction: name-required /
  // name-length when a name is supplied, and the self-parent 400 (preserved from PB4-1).
  if (input.name !== undefined) {
    const candidate = normalizeText(input.name)
    if (!candidate) throw new LocalDirectoryValidationError('name is required')
    if (candidate.length > MAX_NAME_LENGTH) throw new LocalDirectoryValidationError(`name must be at most ${MAX_NAME_LENGTH} characters`)
  }
  if (input.parentDepartmentId !== undefined && input.parentDepartmentId !== null && input.parentDepartmentId === departmentId) {
    throw new LocalDirectoryValidationError('a department cannot be its own parent')
  }

  const reparenting = input.parentDepartmentId !== undefined && input.parentDepartmentId !== null

  // PB4-2 (owner design lock, WRITE-POINT enforcement): the target department is locked
  // `FOR UPDATE` and classified active/archived/missing INSIDE the same transaction as the UPDATE,
  // so a concurrent archive cannot land between check and write. On a reparent we lock BOTH the
  // child and the new parent in one `WHERE id IN (...) ORDER BY id FOR UPDATE` statement — the
  // fixed `ORDER BY id` lock order (design lock §2) guarantees two concurrent department-locking
  // transactions never grab the same pair in opposite orders.
  // Precise shape of the locked SELECT below — exactly the columns it projects (gemini review:
  // casting a partial SELECT to the full LocalDepartmentRow would let a future access of an omitted
  // column, e.g. integration_id/created_at/parent_id, be a silent runtime undefined that still compiles).
  type LockedDepartmentRow = Pick<
    LocalDepartmentRow,
    'id' | 'external_department_id' | 'external_parent_department_id' | 'name' | 'order_index' | 'is_active'
  >
  const LOCKED_DEPARTMENT_COLUMNS = 'id, external_department_id, external_parent_department_id, name, order_index, is_active'

  // W1-6: anchor + classification + write share one transaction; a missing department (null → 404)
  // rolls back through `withLocalAnchorTransaction`'s sentinel, so it leaves no anchor.
  return await withLocalAnchorTransaction(orgId, async (client, integration) => {
    const parentId = reparenting ? (input.parentDepartmentId as string) : null
    let childRow: LockedDepartmentRow | undefined
    let parentRow: LockedDepartmentRow | undefined

    if (reparenting) {
      // PB4-3 (cycle detection, owner design lock): a reparent is the only write that can close a
      // department cycle, and two DISJOINT reparents (X→Y ∥ P→Q) can each pass an ancestor check
      // on the stale committed tree yet jointly form a longer loop — the two-row FOR UPDATE below
      // does NOT serialize them, because their locked row sets don't overlap. We therefore serialize
      // ALL reparents within an integration on a single advisory xact lock, so each reparent's
      // ancestor walk observes every prior reparent already committed. READ COMMITTED is required
      // for that observation (a frozen REPEATABLE READ snapshot would miss the just-committed
      // concurrent reparent, defeating the guard); it is the server default here, and
      // `withLocalAnchorTransaction` pins it as this transaction's first statement so the guard
      // cannot be silently defeated by a `default_transaction_isolation` change. (That SET is
      // defense-in-depth — under the production RC default it is a no-op; its mechanism is proven in
      // local-directory-org-cycle-detection.db.test.ts's "SET ... READ COMMITTED is effective".)
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`directory:reparent:${integration.id}`])

      const locked = await client.query(
        `SELECT ${LOCKED_DEPARTMENT_COLUMNS}
           FROM directory_departments
          WHERE id IN ($1, $2) AND integration_id = $3 AND provider = 'local'
          ORDER BY id
          FOR UPDATE`,
        [departmentId, parentId, integration.id],
      )
      const rows = locked.rows as LockedDepartmentRow[]
      childRow = rows.find((r) => r.id === departmentId)
      parentRow = rows.find((r) => r.id === parentId)
    } else {
      const locked = await client.query(
        `SELECT ${LOCKED_DEPARTMENT_COLUMNS}
           FROM directory_departments
          WHERE id = $1 AND integration_id = $2 AND provider = 'local'
          FOR UPDATE`,
        [departmentId, integration.id],
      )
      childRow = locked.rows[0] as LockedDepartmentRow | undefined
    }

    if (!childRow) return null
    if (!childRow.is_active) throw new LocalDirectoryConflictError('department is archived (read-only)')

    let nextParentExternalId: string | null = childRow.external_parent_department_id
    if (input.parentDepartmentId !== undefined) {
      if (input.parentDepartmentId === null) {
        nextParentExternalId = null
      } else {
        if (!parentRow) throw new LocalDirectoryNotFoundError('parent department not found')
        if (!parentRow.is_active) throw new LocalDirectoryConflictError('parent department is archived (read-only)')

        // PB4-3: reject if the child is the new parent itself or an ANCESTOR of the new parent —
        // i.e. the new parent is a descendant of the child, so re-pointing the child under it
        // would close a cycle. We walk the new parent's ancestor chain via the external-parent
        // self-join; the `path` accumulator makes the recursion terminate even on a pre-existing
        // malformed loop (defense in depth — the guard prevents NEW loops, but a hand-inserted one
        // must not hang the walk). Sound because reparents are serialized on the advisory lock above,
        // and the only OTHER writers of external_parent_department_id are clear-to-root (removes an
        // edge) and leaf create (adds a fresh key nothing references) — neither can add a
        // cycle-forming edge, so the parent-pointer graph is stable W.R.T. CYCLES for this walk (a
        // single-statement CTE, atomic under RC).
        const cycle = await client.query(
          `WITH RECURSIVE ancestors AS (
             SELECT d.external_department_id, d.external_parent_department_id,
                    ARRAY[d.external_department_id] AS path
               FROM directory_departments d
              WHERE d.id = $1 AND d.integration_id = $2 AND d.provider = 'local'
             UNION ALL
             SELECT p.external_department_id, p.external_parent_department_id,
                    a.path || p.external_department_id
               FROM ancestors a
               JOIN directory_departments p
                 ON p.integration_id = $2 AND p.provider = 'local'
                AND p.external_department_id = a.external_parent_department_id
              WHERE a.external_parent_department_id IS NOT NULL
                AND NOT (p.external_department_id = ANY(a.path))
           )
           SELECT 1 FROM ancestors WHERE external_department_id = $3 LIMIT 1`,
          [parentId, integration.id, childRow.external_department_id],
        )
        if (cycle.rows.length > 0) {
          throw new LocalDirectoryConflictError(
            'reparent would create a department cycle (the target parent is a descendant of this department)',
          )
        }

        nextParentExternalId = parentRow.external_department_id
      }
    }

    const nextName = input.name !== undefined ? normalizeText(input.name) : childRow.name
    const nextOrderIndex = Number.isFinite(input.orderIndex) ? Math.trunc(input.orderIndex as number) : childRow.order_index

    await client.query(
      `UPDATE directory_departments
          SET name = $1, external_parent_department_id = $2, order_index = $3, updated_at = NOW()
        WHERE id = $4`,
      [nextName, nextParentExternalId, nextOrderIndex, departmentId],
    )

    const reloaded = await client.query(
      `${LOCAL_DEPARTMENT_SELECT} WHERE d.id = $1 AND d.integration_id = $2 AND d.provider = 'local'`,
      [departmentId, integration.id],
    )
    const updated = reloaded.rows[0] as LocalDepartmentRow | undefined
    if (!updated) throw new Error('local department updated but reload failed')
    return summarizeLocalDepartment(updated)
  })
}

/**
 * Archive-not-delete (design lock §12 safety invariant / this plan's SCOPE): flips `is_active`
 * to false and returns the row unchanged otherwise. Never issues a `DELETE`. Idempotent — an
 * already-archived department archives again as a no-op success (there is no "already deleted"
 * failure mode to guard against).
 */
export async function archiveLocalDepartment(orgId: string, departmentId: string): Promise<LocalDepartmentSummary | null> {
  // W1-6: read, flip and reload in the anchor's transaction; a missing department rolls back (404).
  return await withLocalAnchorTransaction(orgId, async (client, integration) => {
    const current = await loadLocalDepartment(client, integration.id, departmentId)
    if (!current) return null

    if (current.is_active) {
      await client.query(`UPDATE directory_departments SET is_active = false, updated_at = NOW() WHERE id = $1`, [departmentId])
    }

    const updated = await loadLocalDepartment(client, integration.id, departmentId)
    if (!updated) throw new Error('local department archived but reload failed')
    return summarizeLocalDepartment(updated)
  })
}

// ---------------------------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------------------------

export interface LocalAccountSummary {
  id: string
  integrationId: string
  externalUserId: string
  externalKey: string
  name: string
  email: string | null
  mobile: string | null
  title: string | null
  isActive: boolean
  localUserId: string | null
  createdAt: string
  updatedAt: string
}

interface LocalAccountRow {
  id: string
  integration_id: string
  external_user_id: string
  external_key: string
  name: string
  email: string | null
  mobile: string | null
  title: string | null
  is_active: boolean
  created_at: string
  updated_at: string
  local_user_id: string | null
  link_status: string | null
  match_strategy: string | null
}

const LOCAL_ACCOUNT_SELECT = `
  SELECT a.id, a.integration_id, a.external_user_id, a.external_key, a.name, a.email, a.mobile,
         a.title, a.is_active, a.created_at, a.updated_at, l.local_user_id, l.link_status, l.match_strategy
    FROM directory_accounts a
    LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
`

type LocalAccountArchivePeek = {
  localUserId: string
  profile: boolean
  integrationId: string
  linkStatus: string | null
  matchStrategy: string | null
}

/** Link user, profile marker, and integration, read on the pool before any lock. */
async function readLocalAccountArchivePeek(accountId: string): Promise<LocalAccountArchivePeek> {
  const result = await query<{
    local_user_id: string | null
    link_status: string | null
    match_strategy: string | null
    integration_id: string | null
  }>(
    `SELECT l.local_user_id, l.link_status, l.match_strategy, a.integration_id
       FROM directory_accounts a
       LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
      WHERE a.id = $1 AND a.provider = 'local'`,
    [accountId],
  )
  const row = result.rows[0]
  return {
    localUserId: String(row?.local_user_id ?? ''),
    profile: isLocalMemberProfileLink(row),
    integrationId: String(row?.integration_id ?? ''),
    linkStatus: row?.link_status ?? null,
    matchStrategy: row?.match_strategy ?? null,
  }
}

function sameArchiveLinkProvenance(
  row: { link_status?: string | null; match_strategy?: string | null } | null | undefined,
  peeked: LocalAccountArchivePeek,
): boolean {
  return (row?.link_status ?? null) === peeked.linkStatus
    && (row?.match_strategy ?? null) === peeked.matchStrategy
}

async function loadLocalAccount(
  client: LocalDirectoryTransactionClient,
  integrationId: string,
  accountId: string,
): Promise<LocalAccountRow | null> {
  const result = await client.query(
    `${LOCAL_ACCOUNT_SELECT} WHERE a.id = $1 AND a.integration_id = $2 AND a.provider = 'local'`,
    [accountId, integrationId],
  )
  return (result.rows[0] as LocalAccountRow | undefined) ?? null
}

function summarizeLocalAccount(row: LocalAccountRow): LocalAccountSummary {
  return {
    id: row.id,
    integrationId: row.integration_id,
    externalUserId: row.external_user_id,
    externalKey: row.external_key,
    name: row.name,
    email: row.email,
    mobile: row.mobile,
    title: row.title,
    isActive: row.is_active,
    localUserId: row.local_user_id ?? null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  }
}

/**
 * Caller-selectable `directory_account_links.match_strategy` values for `createLocalAccount`.
 * Closed: `resolveLocalAccountMatchStrategy` accepts only these, so the old route cannot set a
 * strategy. `local_member_profile` is not a member; the local member profile service writes it.
 */
export const LOCAL_ACCOUNT_MATCH_STRATEGIES = ['local_explicit'] as const
export type LocalAccountMatchStrategy = (typeof LOCAL_ACCOUNT_MATCH_STRATEGIES)[number]
export const DEFAULT_LOCAL_ACCOUNT_MATCH_STRATEGY: LocalAccountMatchStrategy = 'local_explicit'

/** Server-only link written by the local member profile service. Never a caller-selected strategy. */
export const LOCAL_MEMBER_PROFILE_MATCH_STRATEGY = 'local_member_profile'
/** Not `linked`: other admin-authority consumers treat every linked account as a grant. */
export const LOCAL_MEMBER_PROFILE_LINK_STATUS = 'profile'

// The legacy account and membership editors must not change phone visibility through a profile.
const EXCLUDE_MEMBER_PROFILE = `AND NOT EXISTS (
  SELECT 1 FROM directory_account_links l
  WHERE l.directory_account_id = directory_accounts.id
    AND (l.link_status = 'profile' OR l.match_strategy = 'local_member_profile')
)`

export async function canManageLocalMemberProfile(
  client: OrgMembershipHistoryClient,
  actorId: string,
  lock: boolean,
): Promise<boolean> {
  const actor = await client.query(
    `WITH members AS (${activeMembers}) ${actorQuery(lock)}`,
    ['default', actorId],
  )
  if (actor.rows[0]?.manager !== true) return false
  if (lock) {
    const membership = await client.query(
      `SELECT 1
         FROM user_orgs
        WHERE user_id = $1::text AND org_id = $2 AND is_active IS TRUE
        FOR SHARE`,
      [actorId, 'default'],
    )
    if (membership.rows.length !== 1) return false
  }
  return true
}

function isLocalMemberProfileLink(
  row: { match_strategy?: string | null; link_status?: string | null } | undefined,
): boolean {
  if (!row) return false
  return row.match_strategy === LOCAL_MEMBER_PROFILE_MATCH_STRATEGY
    || row.link_status === LOCAL_MEMBER_PROFILE_LINK_STATUS
}

/** Resolves the optional input to a member of the closed set; anything else is a validation error. */
export function resolveLocalAccountMatchStrategy(value: unknown): LocalAccountMatchStrategy {
  if (value === undefined) return DEFAULT_LOCAL_ACCOUNT_MATCH_STRATEGY
  if (
    typeof value === 'string'
    && (LOCAL_ACCOUNT_MATCH_STRATEGIES as readonly string[]).includes(value)
  ) {
    return value as LocalAccountMatchStrategy
  }
  throw new LocalDirectoryValidationError('matchStrategy is not supported')
}

export interface CreateLocalAccountInput {
  orgId: string
  /** An EXISTING platform `users.id` — a local account always links to a real platform user. */
  localUserId: string
  name?: string
  email?: string | null
  mobile?: string | null
  title?: string | null
  actorId?: string
  /** Member of `LOCAL_ACCOUNT_MATCH_STRATEGIES`; default `'local_explicit'`. */
  matchStrategy?: LocalAccountMatchStrategy
  /**
   * Slice C (#6079): refuse with `LocalDirectoryMembershipHistoryError` when the user already has ANY
   * `user_orgs` row for `orgId` (active or deactivated) or applied deprovision evidence, instead of
   * reviving the row (`upsertActiveUserOrgMembership`) and superseding the evidence
   * (`supersedeDeprovisionEvidenceForAccessGraphWrite`).
   *
   * Opt-in, set by `POST /api/admin/directory/local/accounts` (the only production caller). It is NOT
   * the service default because service-level callers rely on the designed access-graph override
   * semantics that this guard would refuse: an explicit administrator binding supersedes open
   * evidence (directory-access-graph-mutex.db.test.ts, "local account create and archive both
   * invalidate open evidence"), and a local account may sit next to an existing directory binding in
   * the same org (attendance-w4pre1b-user-orgs-lifecycle.db.test.ts F3 double binding).
   */
  refuseMembershipHistory?: boolean
}

type LocalAccountFields = {
  orgId: string
  localUserId: string
  name: string
  email: string | null
  mobile: string | null
  title: string | null
}

async function insertLocalAccount(
  client: LocalDirectoryTransactionClient,
  integrationId: string,
  account: LocalAccountFields,
): Promise<string> {
  const inserted = await client.query(
    `INSERT INTO directory_accounts (
           integration_id, provider, corp_id, external_user_id, external_key, name, email, mobile,
           title, is_active, raw, last_seen_at, created_at, updated_at
         )
         VALUES ($1, 'local', NULL, $2, $3, $4, $5, $6, $7, true, $8::jsonb, NOW(), NOW(), NOW())
         RETURNING id`,
    [
      integrationId,
      account.localUserId,
      `${account.orgId}:${account.localUserId}`,
      account.name,
      account.email,
      account.mobile,
      account.title,
      // Provenance ONLY — NO leader_in_dept here (design lock §5.3 owner fix).
      JSON.stringify({ source: 'local', localUserId: account.localUserId }),
    ],
  )
  return (inserted.rows[0] as { id: string }).id
}

async function linkLocalAccount(
  client: LocalDirectoryTransactionClient,
  accountId: string,
  localUserId: string,
  matchStrategy: LocalAccountMatchStrategy,
): Promise<void> {
  // Same ON CONFLICT (directory_account_id) DO UPDATE shape directory-sync.ts's own
  // admission/link paths use (see e.g. syncDirectoryIntegration's link upsert).
  await client.query(
    `INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy, created_at, updated_at)
         VALUES ($1, $2, 'linked', $3::text, NOW(), NOW())
         ON CONFLICT (directory_account_id) DO UPDATE SET
           local_user_id = EXCLUDED.local_user_id,
           link_status = EXCLUDED.link_status,
           match_strategy = EXCLUDED.match_strategy,
           updated_at = NOW()`,
    [accountId, localUserId, matchStrategy],
  )
}

/**
 * Makes somebody a manual member of an organization whose membership an administrator gives back by
 * hand: the local account vouches for them from then on, so the next departure run leaves the
 * membership alone. An account that exists is used, an archived one is active again.
 *
 * Runs in the caller's transaction. The caller has the anchor (`integrationId`) before it locks the
 * person, holds that lock, and writes the membership itself.
 */
export async function ensureLocalAccountInTransaction(
  client: LocalDirectoryTransactionClient,
  integrationId: string,
  member: { orgId: string; localUserId: string },
): Promise<void> {
  const existing = await client.query(
    `UPDATE directory_accounts
        SET is_active = true, updated_at = NOW()
      WHERE integration_id = $1 AND provider = 'local' AND external_user_id = $2
      RETURNING id`,
    [integrationId, member.localUserId],
  )
  let accountId = (existing.rows[0] as { id: string } | undefined)?.id
  if (!accountId) {
    const person = await client.query(`SELECT name, email FROM users WHERE id = $1`, [member.localUserId])
    const user = person.rows[0] as { name: string | null; email: string | null } | undefined
    accountId = await insertLocalAccount(client, integrationId, {
      ...member,
      name: (normalizeText(user?.name) || normalizeText(user?.email) || member.localUserId).slice(0, MAX_NAME_LENGTH),
      email: user?.email ?? null,
      mobile: null,
      title: null,
    })
  }
  await linkLocalAccount(client, accountId, member.localUserId, DEFAULT_LOCAL_ACCOUNT_MATCH_STRATEGY)
}

/**
 * Creates a `provider='local'` account row bound to an existing platform user, and links it via
 * `directory_account_links` — never `user_external_identities` (design lock §5.3: local users
 * authenticate through the normal local login/session path, not an external-identity bind).
 *
 * `external_key = '<org_id>:<local_user_id>'` (design lock §5.3), so the same platform user can
 * hold one local directory account per org under both the legacy global key and the planned
 * corp-scoped directory-account key.
 */
export async function createLocalAccount(input: CreateLocalAccountInput): Promise<LocalAccountSummary> {
  const localUserId = normalizeText(input.localUserId)
  if (!localUserId) throw new LocalDirectoryValidationError('localUserId is required')

  const actorId = normalizeText(input.actorId) || 'system:local-directory'
  const matchStrategy = resolveLocalAccountMatchStrategy(input.matchStrategy)

  try {
    // W1-6: the anchor, the account, its link and the user's org membership commit together or not at
    // all — a missing/inactive user, an over-long name, a duplicate account or any DB fault in here
    // rolls the anchor back too.
    return await withLocalAnchorTransaction(input.orgId, async (client, integration) => {
      const lockedUsers = await lockUsersForAccessGraphWrite(client, [localUserId])
      const user = lockedUsers.get(localUserId)
      // Strict mode: somebody who belongs to another organization is answered like somebody who does not exist.
      if (isMultiOrgStrict() && (!user || await isHomeOrgElsewhere(client, { userId: localUserId, orgId: input.orgId }))) {
        throw new AccountLinkRefusedError('PRINCIPAL_NOT_IN_ORG')
      }
      if (!user) throw new LocalDirectoryNotFoundError('local user not found')
      if (!user.isActive) throw new LocalDirectoryConflictError('local user is inactive')

      const name = normalizeText(input.name) || normalizeText(user.name) || normalizeText(user.email) || localUserId
      if (name.length > MAX_NAME_LENGTH) {
        throw new LocalDirectoryValidationError(`name must be at most ${MAX_NAME_LENGTH} characters`)
      }
      const email = input.email !== undefined ? normalizeText(input.email) || null : user.email
      const mobile = input.mobile !== undefined ? normalizeText(input.mobile) || null : null
      const title = input.title !== undefined ? normalizeText(input.title) || null : null

      const accountId = await insertLocalAccount(client, integration.id, {
        orgId: input.orgId, localUserId, name, email, mobile, title,
      })

      // Slice C guard. Runs under the user's access-graph row lock taken above and BEFORE the link,
      // the membership upsert and the evidence supersede; a refusal rolls back the whole transaction
      // (the account row just inserted and the anchor included). It sits after the account INSERT on
      // purpose: an existing local account for this user in this org keeps answering the unchanged
      // duplicate 409 (unique violation, mapped below) rather than this guard's code.
      if (input.refuseMembershipHistory === true) {
        const history = await readOrgMembershipHistory(client, { userId: localUserId, orgId: input.orgId })
        if (history.hasOrgRow || history.deprovisionApplied) {
          throw new LocalDirectoryMembershipHistoryError()
        }
      }

      await linkLocalAccount(client, accountId, localUserId, matchStrategy)

      // W4-PRE-1b item A: this connects an EXISTING platform user (`localUserId`, validated
      // above) to `input.orgId` via a local directory account — maintain their ACTIVE
      // membership in the SAME transaction. Imported from directory-sync.ts rather than
      // reimplemented (this file's own header: "directory-sync.ts is edited nowhere by this
      // file" — same convention the anchor helpers already follow).
      // MO-A3a: outside the person's home the whole creation is refused and rolled back.
      await refusingOutsideHome(upsertActiveUserOrgMembership(client, { userId: localUserId, orgId: input.orgId }))
      await supersedeDeprovisionEvidenceForAccessGraphWrite(client, {
        userIds: [localUserId],
        actorId,
        reason: 'local directory account created by an administrator',
      })

      const created = await loadLocalAccount(client, integration.id, accountId)
      if (!created) throw new Error('local account created but reload failed')
      return summarizeLocalAccount(created)
    }, [localUserId])
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new LocalDirectoryConflictError('a local directory account already exists for this user in this org')
    }
    throw error
  }
}

export interface UpdateLocalAccountInput {
  name?: string
  email?: string | null
  mobile?: string | null
  title?: string | null
}

export async function updateLocalAccount(
  orgId: string,
  accountId: string,
  input: UpdateLocalAccountInput,
): Promise<LocalAccountSummary | null> {
  // Pure input validation (name-required / name-length when a name is supplied) stays before the
  // transaction — it needs no DB read.
  if (input.name !== undefined) {
    const candidate = normalizeText(input.name)
    if (!candidate) throw new LocalDirectoryValidationError('name is required')
    if (candidate.length > MAX_NAME_LENGTH) throw new LocalDirectoryValidationError(`name must be at most ${MAX_NAME_LENGTH} characters`)
  }

  // PB4-2 (owner design lock, WRITE-POINT enforcement): lock the account row `FOR UPDATE` and
  // classify active/archived/missing in the SAME transaction as the UPDATE, so a concurrent
  // archive cannot land between check and write (TOCTOU-safe). W1-6: the anchor shares it too; a
  // missing account (null → 404) rolls back and leaves no anchor.
  return await withLocalAnchorTransaction(orgId, async (client, integration) => {
    const locked = await client.query(
      `SELECT id, name, email, mobile, title, is_active FROM directory_accounts
        WHERE id = $1 AND integration_id = $2 AND provider = 'local'
          ${EXCLUDE_MEMBER_PROFILE}
        FOR UPDATE`,
      [accountId, integration.id],
    )
    const current = locked.rows[0] as
      | { id: string; name: string; email: string | null; mobile: string | null; title: string | null; is_active: boolean }
      | undefined
    if (!current) return null
    if (!current.is_active) throw new LocalDirectoryConflictError('account is archived (read-only)')

    const nextName = input.name !== undefined ? normalizeText(input.name) : current.name
    const nextEmail = input.email !== undefined ? normalizeText(input.email) || null : current.email
    const nextMobile = input.mobile !== undefined ? normalizeText(input.mobile) || null : current.mobile
    const nextTitle = input.title !== undefined ? normalizeText(input.title) || null : current.title

    await client.query(
      `UPDATE directory_accounts SET name = $1, email = $2, mobile = $3, title = $4, updated_at = NOW() WHERE id = $5`,
      [nextName, nextEmail, nextMobile, nextTitle, accountId],
    )

    const reloaded = await client.query(
      `${LOCAL_ACCOUNT_SELECT} WHERE a.id = $1 AND a.integration_id = $2 AND a.provider = 'local'`,
      [accountId, integration.id],
    )
    const updated = reloaded.rows[0] as LocalAccountRow | undefined
    if (!updated) throw new Error('local account updated but reload failed')
    return summarizeLocalAccount(updated)
  })
}

/**
 * Archive-not-delete, same semantics as `archiveLocalDepartment`. Keeps `directory_account_links`
 * intact. A local member profile uses this same transaction and the one UPDATE below: the
 * integration it already belongs to is share-locked, including when disabled, and membership and
 * deprovision evidence are left unchanged. Any other account still says `link_status='linked'`
 * and still drops membership when it was the last active binding.
 *
 * W4-PRE-1b item B: unlike `applyDirectoryDeprovisionPolicies` (which flips `users.is_active` —
 * a genuine user-level deactivation this line's own boundary reading treats as one that must NOT
 * touch `user_orgs`; see directory-sync.ts's `deactivateUserOrgMembershipIfNoOtherActiveBinding`
 * doc comment — presented to the owner as evidence, not an adjudicated ruling), archiving
 * a local account is a "directory-side binding removal": the underlying link is kept for history
 * but no longer counts as ACTIVE for org-membership purposes (the same-org sibling check below,
 * and every other reader that filters `directory_accounts.is_active=true`, already treats it that
 * way). Left unhandled, an archived account leaves its linked user's `user_orgs` row `is_active=
 * true` forever — the "left the org but retains membership" half of the owner P1 finding. Runs in
 * the SAME transaction as the archive UPDATE, and only when the account was actually linked to a
 * user (`current.local_user_id`) — an account nobody was ever linked to has no membership to
 * reconsider.
 */
export async function archiveLocalAccount(
  orgId: string,
  accountId: string,
  actorIdInput?: string,
  authenticatedTenantId?: string,
): Promise<LocalAccountSummary | null> {
  // W1-6: the read, the archive and the reload share the anchor's transaction; a missing account
  // (null → 404) rolls back and leaves no anchor. The first read takes no lock, so the lock order
  // below (users, then account, then link) is unchanged from before.
  // The account the directory account is linked to is read before the transaction, so that it can be
  // declared as its first lock. Inside the transaction the link is read again: a link that points
  // elsewhere by then stops the archive, which is made again.
  const peeked = await readLocalAccountArchivePeek(accountId)
  const declaredLocalUserId = peeked.localUserId
  const actorId = normalizeText(actorIdInput)
  const userIds = declaredLocalUserId ? [declaredLocalUserId] : []
  if (peeked.profile) {
    if (!actorId || orgId !== 'default' || authenticatedTenantId !== orgId) return null
    userIds.push(actorId)
  }
  return await withLocalAnchorTransaction(orgId, async (client, integration) => {
    const current = await loadLocalAccount(client, integration.id, accountId)
    if (!current) return null
    // Dormant rows included: a link that changed since the peek must not commit an anchor activation.
    if (!sameArchiveLinkProvenance(current, peeked)) {
      throw new LocalDirectoryConflictError('local account binding changed; retry')
    }

    if (current.is_active && (current.local_user_id ?? '') !== declaredLocalUserId) {
      throw new LocalDirectoryConflictError('local account binding changed; retry')
    }
    if (peeked.profile || (current.is_active && declaredLocalUserId)) {
      const lockedUsers = await lockUsersForAccessGraphWrite(client, userIds, { lockOnly: peeked.profile })
      if (peeked.profile && (!lockedUsers.has(actorId) || !await canManageLocalMemberProfile(client, actorId, true))) return null
      if (!lockedUsers.has(declaredLocalUserId)) {
        throw new LocalDirectoryConflictError('local account binding changed; retry')
      }
    }
    if (current.is_active) {
      // Previously its own inner transaction; its early `return` (account already archived by a
      // concurrent caller) is now this helper's return, so the reload below still runs.
      const archiveIfStillActive = async (): Promise<void> => {
        const expectedLocalUserId = current.local_user_id
        const accountResult = await client.query(
          `SELECT id, is_active
             FROM directory_accounts
            WHERE id = $1 AND integration_id = $2 AND provider = 'local'
            FOR UPDATE`,
          [accountId, current.integration_id],
        )
        const lockedAccount = accountResult.rows[0] as { id: string; is_active: boolean } | undefined
        if (!lockedAccount) throw new LocalDirectoryNotFoundError('local account not found')
        if (!lockedAccount.is_active) return

        const linkResult = await client.query(
          `SELECT local_user_id, link_status, match_strategy
             FROM directory_account_links
            WHERE directory_account_id = $1
            FOR UPDATE`,
          [accountId],
        )
        const linkRow = linkResult.rows[0] as {
          local_user_id?: string | null
          link_status?: string | null
          match_strategy?: string | null
        } | undefined
        if (!sameArchiveLinkProvenance(linkRow, peeked)) {
          throw new LocalDirectoryConflictError('local account binding changed; retry')
        }
        const actualLocalUserId = linkRow?.local_user_id ?? null
        if (actualLocalUserId !== expectedLocalUserId) {
          throw new LocalDirectoryConflictError('local account binding changed; retry')
        }

        await client.query(
          `UPDATE directory_accounts
              SET is_active = false, updated_at = NOW()
            WHERE id = $1 AND is_active = TRUE`,
          [accountId],
        )
        if (expectedLocalUserId && !isLocalMemberProfileLink(linkRow)) {
          await deactivateUserOrgMembershipIfNoOtherActiveBinding(client, { userId: expectedLocalUserId, orgId })
          await supersedeDeprovisionEvidenceForAccessGraphWrite(client, {
            userIds: [expectedLocalUserId],
            actorId: actorId || 'system:local-directory',
            reason: 'local directory account archived by an administrator',
          })
        }
      }
      await archiveIfStillActive()
    }

    const updated = await loadLocalAccount(client, integration.id, accountId)
    if (!updated) throw new Error('local account archived but reload failed')
    return summarizeLocalAccount(updated)
  }, userIds, peeked.profile ? peeked.integrationId : undefined)
}

// ---------------------------------------------------------------------------------------------
// Memberships
// ---------------------------------------------------------------------------------------------

export interface LocalMembershipSummary {
  accountId: string
  departmentId: string
  isPrimary: boolean
  createdAt: string
}

interface LocalMembershipRow {
  directory_account_id: string
  directory_department_id: string
  is_primary: boolean
  created_at: string
}

function summarizeLocalMembership(row: LocalMembershipRow): LocalMembershipSummary {
  return {
    accountId: row.directory_account_id,
    departmentId: row.directory_department_id,
    isPrimary: row.is_primary,
    createdAt: new Date(row.created_at).toISOString(),
  }
}

export interface AddLocalMembershipInput {
  orgId: string
  accountId: string
  departmentId: string
}

/**
 * Idempotent add: the SAME (account, department) pair inserted twice yields exactly one row
 * (`ON CONFLICT (directory_account_id, directory_department_id) DO NOTHING` — the table's
 * existing composite PK). A new row starts `is_primary=false`; use
 * `switchLocalPrimaryDepartment` to make a membership primary — that is a SEPARATE, explicit
 * operation on purpose (design lock §5.4: "primary department must be explicit, not inferred").
 */
export async function addLocalMembership(input: AddLocalMembershipInput): Promise<LocalMembershipSummary> {
  // PB4-2 (owner design lock, WRITE-POINT enforcement): lock the account row THEN the department
  // row `FOR UPDATE` (fixed order — account before department, design lock §2 — so no two
  // membership-writing transactions ever grab the same account/department pair in opposite orders
  // and deadlock), classify missing/archived, and add the membership all in ONE transaction. An
  // archive of either target concurrent with this add is serialized by these row locks: it either
  // commits first (we see is_active=false → 409) or waits behind us (the add wins, archive after).
  // W1-6: the anchor is got-or-created first in this same transaction; a 404/409 leaves none.
  return await withLocalAnchorTransaction(input.orgId, async (client, integration) => {
    const accountRes = await client.query(
      `SELECT id, is_active FROM directory_accounts
        WHERE id = $1 AND integration_id = $2 AND provider = 'local'
          ${EXCLUDE_MEMBER_PROFILE}
        FOR UPDATE`,
      [input.accountId, integration.id],
    )
    const account = accountRes.rows[0] as { id: string; is_active: boolean } | undefined
    if (!account) throw new LocalDirectoryNotFoundError('local account not found')
    if (!account.is_active) throw new LocalDirectoryConflictError('account is archived (read-only)')

    const departmentRes = await client.query(
      `SELECT id, is_active FROM directory_departments
        WHERE id = $1 AND integration_id = $2 AND provider = 'local'
        FOR UPDATE`,
      [input.departmentId, integration.id],
    )
    const department = departmentRes.rows[0] as { id: string; is_active: boolean } | undefined
    if (!department) throw new LocalDirectoryNotFoundError('local department not found')
    if (!department.is_active) throw new LocalDirectoryConflictError('department is archived (read-only)')

    const inserted = await client.query(
      `INSERT INTO directory_account_departments (directory_account_id, directory_department_id, is_primary, created_at)
       VALUES ($1, $2, false, NOW())
       ON CONFLICT (directory_account_id, directory_department_id) DO NOTHING
       RETURNING directory_account_id, directory_department_id, is_primary, created_at`,
      [input.accountId, input.departmentId],
    )

    if (inserted.rows[0]) return summarizeLocalMembership(inserted.rows[0] as LocalMembershipRow)

    // Already existed — idempotent re-add reads back the existing row unchanged.
    const existing = await client.query(
      `SELECT directory_account_id, directory_department_id, is_primary, created_at
         FROM directory_account_departments
        WHERE directory_account_id = $1 AND directory_department_id = $2`,
      [input.accountId, input.departmentId],
    )
    const existingRow = existing.rows[0] as LocalMembershipRow | undefined
    if (!existingRow) throw new Error('membership add: row neither inserted nor found')
    return summarizeLocalMembership(existingRow)
  })
}

/**
 * The explicit primary-department switch (design lock §5.4). Requires the membership to already
 * exist (`addLocalMembership` first) — this function only ever moves the primary flag, it does
 * not create memberships. A SINGLE atomic UPDATE sets `is_primary = (this dept)` across every
 * membership of the account (demote-others + promote-this in one statement), so at most one row
 * is ever `is_primary=true` for the account at any point another reader can observe — see the
 * inline comment below for the lock order, the 404 (missing membership) and the PB4-2 full
 * read-only 409 (archived account or any archived membership department) semantics.
 */
export async function switchLocalPrimaryDepartment(
  orgId: string,
  accountId: string,
  departmentId: string,
): Promise<LocalMembershipSummary> {
  // PB4-2 (owner design lock, WRITE-POINT enforcement + FULL read-only): inside ONE transaction we
  // lock the account row, then EVERY department the account is a member of `FOR UPDATE` ordered by
  // department id (the fixed §2 lock order — account first, then departments ascending — so this
  // never deadlocks against add/reparent, which lock in the same order). We then classify:
  //   - the target (account, departmentId) membership must be among the locked set, else 404;
  //   - if the account is archived OR ANY of the account's membership departments is archived, the
  //     WHOLE switch is rejected 409 (full read-only, design lock §4 — no exception for migrating
  //     out of an archived primary; that path goes through PB4-4 reactivation first).
  // Only then the existing single atomic demote-others+promote-this UPDATE runs, still holding the
  // locks so no archive can slip in between the classification and the write.
  // W1-6: the anchor is got-or-created first in this same transaction; a 404/409 leaves none.
  return await withLocalAnchorTransaction(orgId, async (client, integration) => {
    const accountRes = await client.query(
      `SELECT id, is_active FROM directory_accounts
        WHERE id = $1 AND integration_id = $2 AND provider = 'local'
          ${EXCLUDE_MEMBER_PROFILE}
        FOR UPDATE`,
      [accountId, integration.id],
    )
    const account = accountRes.rows[0] as { id: string; is_active: boolean } | undefined
    if (!account) throw new LocalDirectoryNotFoundError('local account not found')

    // Owner P1: lock EVERY department the account is a member of — NOT pre-filtered by
    // provider/integration. The batch UPDATE below touches ALL of the account's membership rows, so
    // classifying only the local subset would let a cross-integration / provider-mislabeled /
    // archived FOREIGN membership (which the schema does not yet forbid, and which a provider sync
    // could seed) be SILENTLY demoted — a cross-scope write and a full-read-only bypass. We collect
    // the whole set, reject the WHOLE switch if any row is foreign or archived, then update ONLY the
    // verified id set.
    const membershipDepts = await client.query(
      `SELECT d.id, d.is_active, d.provider, d.integration_id
         FROM directory_account_departments ad
         JOIN directory_departments d ON d.id = ad.directory_department_id
        WHERE ad.directory_account_id = $1
        ORDER BY d.id
        FOR UPDATE OF d`,
      [accountId],
    )
    const deptRows = membershipDepts.rows as Array<{ id: string; is_active: boolean; provider: string; integration_id: string }>

    // Owner P2: resolve the TARGET first, and treat a missing OR out-of-scope target as 404 — NOT
    // 409. A target membership that does not exist, or whose department is itself cross-integration
    // or non-local, is simply "not a valid local membership to make primary" (the pre-PB4-2
    // scope-hidden semantics), so it stays a 404. Only a legal local target with a MALFORMED SIBLING
    // membership becomes a 409 below. (Lumping the target's own foreign status into the wholesale
    // 409 regressed the documented cross-integration → 404 behaviour.)
    const targetRow = deptRows.find((r) => r.id === departmentId)
    if (!targetRow || targetRow.integration_id !== integration.id || targetRow.provider !== 'local') {
      throw new LocalDirectoryNotFoundError('membership not found; add the membership before setting it primary')
    }

    // Full read-only + scope: with a legal local target established, the account being archived, or
    // ANY of the account's membership departments (target or SIBLING) being archived, or any SIBLING
    // being cross-integration / non-local, rejects the WHOLE switch with zero write (design lock §4 +
    // owner P1). The batch UPDATE would otherwise silently demote those foreign/archived rows. No
    // exception for migrating out of an archived/foreign old-primary. (A foreign TARGET was already
    // 404'd above, so `anyForeign` here can only be a foreign SIBLING.)
    if (!account.is_active) throw new LocalDirectoryConflictError('account is archived (read-only)')
    const anyForeign = deptRows.some((r) => r.integration_id !== integration.id || r.provider !== 'local')
    if (anyForeign) {
      throw new LocalDirectoryConflictError('account has a cross-integration or non-local department membership (read-only)')
    }
    if (deptRows.some((r) => !r.is_active)) {
      throw new LocalDirectoryConflictError('account has an archived department membership (read-only)')
    }

    // Every membership department is now verified local + this-integration + active. Scope the
    // UPDATE to exactly that verified id set — belt-and-suspenders against a foreign membership
    // inserted concurrently after the lock (only a provider sync could, never the local writers).
    const verifiedDeptIds = deptRows.map((r) => r.id)
    await client.query(
      `UPDATE directory_account_departments AS ad
          SET is_primary = (ad.directory_department_id = $2)
        WHERE ad.directory_account_id = $1
          AND ad.directory_department_id = ANY($3::uuid[])`,
      [accountId, departmentId, verifiedDeptIds],
    )

    const result = await client.query(
      `SELECT directory_account_id, directory_department_id, is_primary, created_at
         FROM directory_account_departments
        WHERE directory_account_id = $1 AND directory_department_id = $2`,
      [accountId, departmentId],
    )
    const row = result.rows[0] as LocalMembershipRow | undefined
    if (!row) throw new Error('membership primary switch: row not found after update')
    return summarizeLocalMembership(row)
  })
}
