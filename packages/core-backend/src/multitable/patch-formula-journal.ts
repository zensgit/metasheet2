import { createHash } from 'node:crypto'
import { evaluateUserAuthenticationGate } from '../auth/user-activation'
import { poolManager } from '../integration/db/connection-pool'
import { membershipAtHomeSql } from '../org/org-membership-at-home'
import { listUserPermissions } from '../rbac/service'
import { isDatabaseConnectionLossError } from '../utils/database-errors'
import { hasPermission, type ResolvedRequestAccess } from './access'
import type { PatchContention } from './derived-write-fence'
import type { SheetFieldDefinition } from './loaders'
import {
  createPatchFormulaRepairQueue, patchFormulaActor, type PatchFormulaRepair, type PatchRepairLimit, type PatchRepairResult,
} from './patch-formula-repair'
import type { QueryFn } from './permission-service'

// One generation per actor, direction, record and formula. A late completion
// can only remove its own ticket, never an edit accepted while it was running.
export const LEASE_SECONDS = 8
const POLL_MS = 2_000
const CLAIM_LIMIT = 128

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

// Both reads come from jsonb, in PostgreSQL's canonical key order. Never
// persist raw definitions (which can contain literals), values, or tokens.
function definitionDigest(field: SheetFieldDefinition) {
  return digest([field.name, field.type, field.property])
}

// The sheet read gate accepts write and both wildcards. Compare that shared
// read right even if its spelling changed. Never expand a wildcard to a base
// grant: cross-base checks require a literal permission or ownership.
function withImpliedRead(codes: string[]) {
  const grants = new Set(codes)
  if (hasPermission(codes, 'multitable:write')) grants.add('multitable:read')
  return [...grants]
}

export function originalLimit(actor: PatchFormulaRepair['actor'], access: ResolvedRequestAccess): PatchRepairLimit {
  // Use the authorization that admitted this edit, including database-only
  // principals. A subsequent promotion cannot elevate a queued calculation.
  if (access.isAdminRole) {
    const explicit = actor.user?.role === 'admin' || actor.user?.roles?.includes('admin')
    return { mode: explicit ? 'admin' : 'database', digests: [] }
  }
  return { mode: 'limited', digests: withImpliedRead(access.permissions).map(digest).sort() }
}

// Shared across the source and the one-hop pass for one authored transaction.
export type EditHandoff = { incomplete: boolean; limit?: PatchRepairLimit }

type RepairQueue = ReturnType<typeof createPatchFormulaRepairQueue>
type Target = PatchFormulaRepair['targets'][number]

// A durable source may be replayed from current inputs, even after its own
// commit. Keep its ticket until every contended child has a durable handoff.
class IncompleteHandoff extends Error {}

function needsRecovery(error: unknown): boolean {
  if (error instanceof IncompleteHandoff || isDatabaseConnectionLossError(error)) return true
  // pg-pool exhaustion and a pg client read timeout do not imply that the
  // connection was lost. Neither proves that materialization completed.
  if (error instanceof Error && (error.message === 'timeout exceeded when trying to connect'
    || error.message === 'Query read timeout')) return true
  const code = (error as { code?: string })?.code
  return code === '40001' || code === '57014' || code === '40P01' || code === '55P03'
}

export async function journalTransaction<T>(run: (query: QueryFn) => Promise<T>) {
  return poolManager.get().transaction(async ({ query }) => {
    // These are post-commit bookkeeping transactions. Never wait behind an
    // unrelated DDL lock indefinitely after the authored edit has succeeded.
    await query("SET LOCAL lock_timeout = '250ms'")
    return run(query)
  })
}

async function recordRepairs(work: PatchFormulaRepair[]) {
  const targets = new Map<string, Target>()
  const rows = work.flatMap(({ actor, sheetId, recordId, fromSheetId, limit, targets: fields }) => {
    const identity = {
      sheet_id: sheetId, record_id: recordId, source_sheet_id: fromSheetId,
      actor_id: actor.user?.id, tenant_id: actor.authenticatedTenantId || undefined, api_token_id: actor.apiTokenId,
      access_mode: limit.mode, permission_digests: limit.digests,
    }
    return fields.flatMap(target => {
      const fieldDigest = definitionDigest(target.field)
      const key = digest([identity, target.field.id, fieldDigest])
      // PostgreSQL cannot upsert the same key twice in one statement.
      if (targets.has(key)) return []
      targets.set(key, target)
      return [{
        ...identity, work_key: key, field_id: target.field.id, field_digest: fieldDigest, input_field_ids: target.inputIds,
      }]
    })
  })
  // A shared key lock allows ordinary non-key updates. Never wait behind
  // FOR UPDATE. In that case save the legacy ticket as well, but keep the
  // source receipt until its transfer can be protected against deletion.
  const saved = await journalTransaction(query => query(`INSERT INTO meta_patch_formula_repairs
      (work_key, due_at, sheet_id, record_id, incarnation, source_sheet_id, field_id, field_digest, input_field_ids,
       actor_id, tenant_id, api_token_id, access_mode, permission_digests, protected_record_id)
    SELECT j.work_key, clock_timestamp() + $2 * interval '1 second', j.sheet_id, j.record_id, r.yjs_incarnation,
           j.source_sheet_id, j.field_id, j.field_digest, j.input_field_ids,
           j.actor_id, j.tenant_id, j.api_token_id, j.access_mode, j.permission_digests, guard.id
      FROM jsonb_to_recordset($1::jsonb) AS j(
        work_key text, sheet_id text, record_id text, source_sheet_id text, field_id text, field_digest text,
        input_field_ids text[], actor_id text, tenant_id text, api_token_id text, access_mode text, permission_digests text[])
      JOIN meta_records r ON r.sheet_id = j.sheet_id AND r.id = j.record_id
      LEFT JOIN LATERAL (
        SELECT id FROM meta_records WHERE id = r.id AND sheet_id = r.sheet_id
        FOR KEY SHARE SKIP LOCKED
      ) guard ON true
     ORDER BY j.work_key
    ON CONFLICT (work_key) DO UPDATE SET ticket = EXCLUDED.ticket, due_at = EXCLUDED.due_at,
      incarnation = EXCLUDED.incarnation, input_field_ids = EXCLUDED.input_field_ids,
      protected_record_id = coalesce(EXCLUDED.protected_record_id, meta_patch_formula_repairs.protected_record_id)
    RETURNING work_key, ticket, protected_record_id IS NULL AS unprotected`, [JSON.stringify(rows), LEASE_SECONDS]))
  let complete = true
  for (const row of saved.rows as Array<{ work_key: string; ticket: string; unprotected: boolean }>) {
    targets.get(row.work_key)!.ticket = row.ticket
    if (row.unprotected) complete = false
  }
  // A record that vanished between contention and registration has no work.
  for (const item of work) item.targets = item.targets.filter(target => target.ticket)
  return complete
}

/** Batch one pass before its response (or its source acknowledgement). Only
 * confirmed conflicts enter here. A rolling upgrade without the new table
 * retains the prior in-memory behavior and the committed user's response. */
export async function collectPatchRepairs<T>(
  queue: Pick<RepairQueue, 'enqueue'>, req: PatchFormulaRepair['actor'],
  source: { editAccess: ResolvedRequestAccess; fromSheetId?: string; parent?: PatchFormulaRepair; handoff?: EditHandoff },
  run: (onBusy: PatchContention) => Promise<T>,
): Promise<T> {
  const work: PatchFormulaRepair[] = []
  let actor: PatchFormulaRepair['actor'] | null | undefined
  let limit = source.parent?.limit ?? source.handoff?.limit
  const onBusy: PatchContention = (recordId, sheetId, targets) => {
    if (!targets.length) return
    if (actor === undefined) actor = patchFormulaActor(req)
    if (!actor || actor.user?.id !== source.editAccess.userId) {
      if (source.handoff) source.handoff.incomplete = true
      return
    }
    limit ??= originalLimit(actor, source.editAccess)
    work.push({
      actor, sheetId, recordId, limit, fromSheetId: source.fromSheetId,
      targets: targets.map(({ field, inputIds }) => ({ field, inputIds })),
    })
  }
  const flush = async () => {
    let complete = false
    try {
      complete = await recordRepairs(work)
    } catch {
      console.warn('[multitable] Formula repair registration unavailable, queued in memory')
    }
    for (const item of work) if (item.targets.length) queue.enqueue(item)
    if (!complete) {
      // A process-local queue cannot replace a committed edit receipt.
      if (source.handoff) source.handoff.incomplete = true
      if (source.parent?.targets.some(target => target.ticket)) throw new IncompleteHandoff()
    }
  }
  try {
    return await run(onBusy)
  } finally {
    if (work.length) await flush()
  }
}

function ticketsOf(work: PatchFormulaRepair) {
  return work.targets.flatMap(target => target.ticket ?? [])
}

export async function removeCompleted(remove: (query: QueryFn) => Promise<unknown>) {
  try {
    await journalTransaction(remove)
  } catch (error) {
    // A renewal or a newer edit can briefly lock a completed ticket. Retry
    // only the original generation, in a new bounded transaction. Never run
    // the calculation again here. A second failure still leaves the lease.
    const code = (error as { code?: unknown })?.code
    if (code !== '55P03' && code !== '40P01') throw error
    await journalTransaction(remove)
  }
}

async function acknowledge(tickets: string[]) {
  if (!tickets.length) return
  await removeCompleted(query =>
    query('DELETE FROM meta_patch_formula_repairs WHERE ticket = ANY($1::uuid[])', [tickets]))
}

type ActiveUser = {
  is_active: boolean
  role: string
  activation_status: string
  deleted_at: Date | null
  purged_at: Date | null
  must_change_password: boolean
  rbac_admin: boolean
}

// Resolve inside the calculation transaction, not from the old request or
// the claiming worker. Stored digests can only narrow a live grant.
export async function liveAccess(
  query: QueryFn, work: Pick<PatchFormulaRepair, 'actor' | 'limit' | 'sheetId' | 'fromSheetId'>,
): Promise<ResolvedRequestAccess | null> {
  const { actor, limit } = work
  const userId = String(actor.user?.id ?? '')
  if (!userId) return null
  const tenant = actor.authenticatedTenantId || null
  const result = await query(`SELECT u.is_active, u.role, u.activation_status, u.deleted_at, u.purged_at, u.must_change_password,
      EXISTS (SELECT 1 FROM user_roles WHERE user_id = u.id AND role_id = 'admin') AS rbac_admin
    FROM users u WHERE u.id = $1
      AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM user_orgs m
        WHERE m.user_id = u.id AND m.org_id = $2 AND m.is_active AND ${membershipAtHomeSql('m.user_id', 'm.org_id')}))
      AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM multitable_api_tokens t JOIN meta_sheets s ON s.id = $4
        WHERE t.id = $3 AND t.created_by = u.id AND NOT t.revoked AND t.scopes ? 'records:write'
          AND (t.expires_at IS NULL OR t.expires_at > clock_timestamp())
          AND (coalesce(cardinality(t.base_ids), 0) = 0 OR s.base_id = ANY(t.base_ids))
          AND (coalesce(cardinality(t.sheet_ids), 0) = 0 OR s.id = ANY(t.sheet_ids))))`,
  [userId, tenant, actor.apiTokenId ?? null, work.fromSheetId ?? work.sheetId])
  const user = result.rows[0] as ActiveUser | undefined
  if (!user?.is_active || user.must_change_password || evaluateUserAuthenticationGate(user)) return null
  const isAdminRole = limit.mode === 'admin'
    ? user.role === 'admin' || user.rbac_admin
    : limit.mode === 'database' && user.rbac_admin
  const current = await listUserPermissions(userId, query)
  const ceiling = limit.mode === 'limited' ? new Set(limit.digests) : null
  const permissions = ceiling ? withImpliedRead(current).filter(code => ceiling.has(digest(code))) : current
  return { userId, permissions, isAdminRole, authenticatedTenantId: tenant ?? undefined }
}

/** Called after the calculation acquired its record and input locks. A new
 * generation, a replacement record or a deactivated account cannot inherit
 * the old computation. Even memory-only work rechecks current grants. */
export async function checkPatchRepair(query: QueryFn, work: PatchFormulaRepair) {
  const tickets = ticketsOf(work)
  let targets = work.targets
  if (tickets.length) {
    // The calculation holds the target row. Do not lock its ticket as well:
    // another edit must be able to register a successor before we commit.
    // Acknowledgement is always conditional on the generation we observed.
    // A protected FK disappears on physical deletion, not on a Yjs rotation.
    // Use the row projection so a pre-migration ticket still checks its old
    // document identity during a rolling upgrade with the previous schema.
    const found = await query(`SELECT p.ticket
      FROM meta_patch_formula_repairs p JOIN meta_records r ON r.id = p.record_id AND r.sheet_id = p.sheet_id
      WHERE p.ticket = ANY($1::uuid[]) AND (r.yjs_incarnation IS NOT DISTINCT FROM p.incarnation
        OR to_jsonb(p)->>'protected_record_id' = r.id)`, [tickets])
    const live = new Set((found.rows as Array<{ ticket: string }>).map(row => row.ticket))
    targets = work.targets.filter(target => !target.ticket || live.has(target.ticket))
  }
  if (!targets.length) return null
  const access = await liveAccess(query, work)
  return access ? { targets, access } : null
}

type Claim = SheetFieldDefinition & {
  ticket: string
  actor_id: string
  tenant_id: string | null
  api_token_id: string | null
  access_mode: PatchRepairLimit['mode']
  permission_digests: string[]
  sheet_id: string
  source_sheet_id: string | null
  record_id: string
  input_field_ids: string[]
  field_digest: string
}

/** Lease with the database clock. A claim rotates the ticket, so a slow
 * process cannot acknowledge a takeover. Row locks last only for this scan. */
export async function recoverPatchRepairs(queue: Pick<RepairQueue, 'tickets' | 'enqueue'>) {
  const tickets = queue.tickets()
  const claimed = await journalTransaction(async query => {
    if (tickets.length) {
      await query(`WITH renewing AS (
          SELECT ticket FROM meta_patch_formula_repairs
          WHERE ticket = ANY($1::uuid[]) AND due_at <= now() + $2 * interval '0.5 second'
          ORDER BY work_key FOR UPDATE SKIP LOCKED
        )
        UPDATE meta_patch_formula_repairs p SET due_at = clock_timestamp() + $2 * interval '1 second'
        FROM renewing WHERE p.ticket = renewing.ticket`,
      [tickets, LEASE_SECONDS])
    }
    return query(`WITH due AS (
        SELECT work_key FROM meta_patch_formula_repairs WHERE due_at <= now()
        ORDER BY due_at, work_key LIMIT $1 FOR UPDATE SKIP LOCKED
      ), claimed AS (
        UPDATE meta_patch_formula_repairs p SET ticket = gen_random_uuid(), due_at = clock_timestamp() + $2 * interval '1 second'
        FROM due WHERE p.work_key = due.work_key RETURNING p.*
      )
      SELECT c.*, f.id, f.name, f.type, f.property FROM claimed c
      LEFT JOIN meta_fields f ON f.id = c.field_id AND f.sheet_id = c.sheet_id`, [CLAIM_LIMIT, LEASE_SECONDS])
  })
  const obsolete: string[] = []
  for (const row of claimed.rows as Claim[]) {
    if (!row.id || row.type !== 'formula' || definitionDigest(row) !== row.field_digest) {
      obsolete.push(row.ticket)
      continue
    }
    queue.enqueue({
      actor: {
        user: { id: row.actor_id }, authenticatedTenantId: row.tenant_id ?? undefined,
        ...(row.api_token_id ? { apiTokenId: row.api_token_id } : {}),
      },
      limit: { mode: row.access_mode, digests: row.permission_digests },
      sheetId: row.sheet_id, recordId: row.record_id, fromSheetId: row.source_sheet_id ?? undefined,
      targets: [{
        field: { id: row.id, name: row.name, type: row.type, property: row.property },
        inputIds: row.input_field_ids, ticket: row.ticket,
      }],
    })
  }
  await acknowledge(obsolete)
  return claimed.rows.length
}

export function createJournaledPatchRepairs(
  run: (work: PatchFormulaRepair) => Promise<PatchRepairResult>,
  edits?: { scan(): Promise<void>; drain(): Promise<void> },
) {
  const queue = createPatchFormulaRepairQueue(async work => {
    const tickets = ticketsOf(work)
    const result = await run(work).catch(async (error: unknown) => {
      // A lost connection may leave COMMIT's outcome unknown. Let the lease
      // expire instead of discarding unfinished work or spinning on a bad DB.
      // Explicit refusals and unrelated calculation errors remain terminal.
      if (!needsRecovery(error)) await acknowledge(tickets)
      throw error
    })
    // Includes propagation to dependants. Never delete a source just because
    // its own row committed: a crash before fan-out must replay that stage.
    if (result === 'done') await acknowledge(tickets)
    return result
  })
  function start() {
    let active: Promise<void> | undefined
    let warned = false
    const tick = () => {
      if (active) return
      // Different tables, independent transactions. Trouble with one journal
      // must not prevent the other from being renewed, claimed or drained.
      active = Promise.allSettled([recoverPatchRepairs(queue), edits?.scan()]).then(results => {
        const failed = results.some(result => result.status === 'rejected')
        if (failed && !warned) console.warn('[multitable] Formula repair recovery unavailable')
        warned = failed
      }).finally(() => { active = undefined })
    }
    const timer = setInterval(tick, POLL_MS)
    timer.unref()
    tick()
    return async () => {
      clearInterval(timer)
      await active
    }
  }
  async function drain() {
    // A recovered edit may hand several busy fields to the existing queue.
    await edits?.drain()
    await queue.drain()
  }
  return { ...queue, start, drain }
}
