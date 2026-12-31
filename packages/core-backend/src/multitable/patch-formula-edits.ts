import type { ResolvedRequestAccess } from './access'
import { journalTransaction, LEASE_SECONDS, liveAccess, originalLimit, removeCompleted, type EditHandoff } from './patch-formula-journal'
import { patchFormulaActor, type PatchFormulaRepair } from './patch-formula-repair'
import type { QueryFn } from './permission-service'

// Unlike a per-formula retry, this receipt exists even when the writer exits
// before it can read the first formula. Never use it to repeat a user edit.
export type PatchEdit = Pick<PatchFormulaRepair, 'actor' | 'limit' | 'sheetId' | 'recordId'> & {
  ticket: string
  changedFieldIds: string[]
}

export type PatchEditStage = {
  handoff: EditHandoff
  record: (
    query: QueryFn, sheetId: string, changes: ReadonlyMap<string, ReadonlySet<string>>, hasFormulas: boolean,
  ) => Promise<void>
}

export class PatchEditUnavailable extends Error {
  readonly code = 'FORMULA_RECOVERY_UNAVAILABLE'
  constructor() {
    super('Formula recovery is unavailable. No change was committed for this edit.')
  }
}

type Claim = {
  ticket: string
  sheet_id: string
  record_id: string
  changed_field_ids: string[]
  actor_id: string
  tenant_id: string | null
  api_token_id: string | null
  access_mode: PatchEdit['limit']['mode']
  permission_digests: string[]
}

async function stageEdits(
  query: QueryFn, sheetId: string, changes: ReadonlyMap<string, ReadonlySet<string>>, hasFormulas: boolean,
  request: PatchEdit['actor'], access: ResolvedRequestAccess, handoff: EditHandoff,
) {
  let rows = [...changes].filter(([, ids]) => ids.size).map(([id, ids]) => ({ id, fields: [...ids] }))
  if (!rows.length) return []
  if (!hasFormulas) {
    // A plain source can still feed a stored formula in another sheet.
    // One query per batch. Stop at the first matching link for each id so
    // a large paste can still use the reverse index. Plain unlinked edits
    // neither open nor need the journal, including during a rolling upgrade.
    const linked = await query(`SELECT e.id FROM unnest($1::text[]) e(id)
      CROSS JOIN LATERAL (
        SELECT 1 FROM meta_links l JOIN meta_records r ON r.id = l.record_id
        JOIN meta_fields f ON f.sheet_id = r.sheet_id AND f.type = 'formula'
        WHERE l.foreign_record_id = e.id LIMIT 1
      ) linked`, [rows.map(row => row.id)])
    const ids = new Set((linked.rows as Array<{ id: string }>).map(row => row.id))
    rows = rows.filter(row => ids.has(row.id))
    if (!rows.length) return []
  }
  const actor = patchFormulaActor(request)
  if (!actor || actor.user?.id !== access.userId) throw new PatchEditUnavailable()
  const limit = originalLimit(actor, access)
  handoff.limit = limit
  // This is the writer's query, never an independent pool transaction.
  // The INSERT is last in the writer transaction. Allow a brief lock (e.g.
  // vacuum truncation) to clear, without extending a shorter database limit.
  await query(`SELECT set_config('lock_timeout', '250ms', true)
    WHERE current_setting('lock_timeout')::interval NOT BETWEEN interval '1ms' AND interval '250ms'`)
  const inserted = await query(`INSERT INTO meta_patch_formula_edits
      (due_at, sheet_id, record_id, version, changed_field_ids,
       actor_id, tenant_id, api_token_id, access_mode, permission_digests)
    SELECT clock_timestamp() + $2 * interval '1 second', r.sheet_id, r.id, r.version, e.fields,
           $4, $5, $6, $7, $8::text[]
      FROM jsonb_to_recordset($1::jsonb) AS e(id text, fields text[])
      JOIN meta_records r ON r.id = e.id AND r.sheet_id = $3
    RETURNING ticket`, [
    JSON.stringify(rows), LEASE_SECONDS, sheetId, actor.user?.id, actor.authenticatedTenantId || null,
    actor.apiTokenId ?? null, limit.mode, limit.digests,
  ])
  const tickets = (inserted.rows as Array<{ ticket: string }>).map(row => row.ticket)
  if (tickets.length !== rows.length || tickets.some(id => !id)) throw new PatchEditUnavailable()
  return tickets
}

// Called under the source record lock. Preserve a later version's edits by
// calculating from current data. ON DELETE CASCADE retires the exact ticket
// even for a subsequent INSERT with the same id, version and creation time.
export async function checkPatchEdit(query: QueryFn, edit: PatchEdit) {
  const found = await query(`SELECT 1 FROM meta_patch_formula_edits e
    JOIN meta_records r ON r.id = e.record_id AND r.sheet_id = e.sheet_id
    WHERE e.ticket = $1 AND e.record_id = $2 AND e.sheet_id = $3
      AND r.version >= e.version`,
  [edit.ticket, edit.recordId, edit.sheetId])
  if (!found.rows.length) return null
  return liveAccess(query, edit)
}

async function acknowledgeEdits(tickets: string[]) {
  if (!tickets.length) return
  try {
    await removeCompleted(query => query(
      'DELETE FROM meta_patch_formula_edits WHERE ticket = ANY($1::uuid[])', [tickets],
    ))
  } catch {
    // The user edit already committed. Leave it eligible for takeover.
    console.warn('[multitable] Formula edit acknowledgement unavailable')
  }
}

export function createPatchEditRecovery(recalculate: (edit: PatchEdit) => Promise<boolean>) {
  const active = new Set<string>()
  const workers = new Set<Promise<void>>()

  // Exactly one scope per authored transaction, including each independently
  // committed row of a partial-success request. A rollback releases only local
  // state. A thrown post-commit error leaves a recoverable database receipt.
  async function track<T>(
    request: PatchEdit['actor'], access: ResolvedRequestAccess, run: (stage: PatchEditStage) => Promise<T>,
  ): Promise<T> {
    const handoff: EditHandoff = { incomplete: false }
    const tickets: string[] = []
    try {
      const result = await run({
        handoff,
        async record(query, sheetId, changes, hasFormulas) {
          try {
            const saved = await stageEdits(query, sheetId, changes, hasFormulas, request, access, handoff)
            for (const id of saved) {
              tickets.push(id)
              active.add(id)
            }
          } catch {
            throw new PatchEditUnavailable()
          }
        },
      })
      if (!handoff.incomplete) await acknowledgeEdits(tickets)
      return result
    } finally {
      for (const id of tickets) active.delete(id)
    }
  }

  async function runOne(row: Claim) {
    try {
      const done = await recalculate({
        ticket: row.ticket,
        sheetId: row.sheet_id, recordId: row.record_id, changedFieldIds: row.changed_field_ids,
        actor: {
          user: { id: row.actor_id }, authenticatedTenantId: row.tenant_id ?? undefined,
          ...(row.api_token_id ? { apiTokenId: row.api_token_id } : {}),
        },
        limit: { mode: row.access_mode, digests: row.permission_digests },
      })
      if (done) await acknowledgeEdits([row.ticket])
    } catch {
      console.warn('[multitable] Interrupted formula edit recovery failed')
    } finally {
      active.delete(row.ticket)
    }
  }

  async function scan() {
    // Renew both in-flight HTTP calculations and takeovers. Claimed rows
    // get a new ticket so even a delayed original acknowledgement is safe.
    const held = [...active]
    const rows = await journalTransaction(async query => {
      if (held.length) {
        await query(`WITH renewing AS (
            SELECT ticket FROM meta_patch_formula_edits WHERE ticket = ANY($1::uuid[])
              AND due_at <= now() + $2 * interval '0.5 second' FOR UPDATE SKIP LOCKED
          )
          UPDATE meta_patch_formula_edits e SET due_at = clock_timestamp() + $2 * interval '1 second'
          FROM renewing WHERE e.ticket = renewing.ticket`, [held, LEASE_SECONDS])
      }
      if (workers.size) return []
      const result = await query(`WITH due AS (
          SELECT ticket FROM meta_patch_formula_edits WHERE due_at <= now()
          ORDER BY due_at, ticket LIMIT 32 FOR UPDATE SKIP LOCKED
        )
        UPDATE meta_patch_formula_edits e SET ticket = gen_random_uuid(),
          due_at = clock_timestamp() + $1 * interval '1 second'
        FROM due WHERE e.ticket = due.ticket RETURNING e.*`, [LEASE_SECONDS])
      return result.rows as Claim[]
    })
    if (!rows.length) return
    for (const row of rows) active.add(row.ticket)
    // One bounded batch per scan, outside the short claim transaction. A
    // wide fan-out must not prevent the next tick from renewing its lease.
    const batch = (async () => {
      for (const row of rows) await runOne(row)
    })().finally(() => workers.delete(batch))
    workers.add(batch)
  }

  return { track, scan, drain: async () => { await Promise.all(workers) } }
}
