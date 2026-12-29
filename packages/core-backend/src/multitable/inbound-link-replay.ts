/**
 * 4c-3 — record-undelete inbound-edge replay (design-lock 2026-07-08, owner-ratified 2026-07-09,
 * semantics = Option A / fail-closed neighbour-consent).
 *
 * When a record R is deleted via `record-service.deleteRecord` with capture enabled, the edges that
 * OTHER records N point at R with (`meta_links` rows where `foreign_record_id = R`) are captured
 * into `meta_link_tombstones (reason='record_delete', source_revision_id = R's delete revision)` —
 * and then destroyed. Restore rebuilds R's row and its OUTBOUND edges from the trash snapshot, but
 * inbound edges lived in the NEIGHBOURS' cells; this module replays them from the tombstones.
 *
 * THE SIX PRECONDITIONS (design-lock §3 — all applied as SQL predicates, NEVER left to FK errors,
 * because a 23503 would roll back the whole restore):
 *   1. R alive           — by construction: callers run this AFTER the restore INSERT, same txn.
 *   2. N alive           — JOIN meta_records n ON n.id = t.record_id
 *   3. F still exists    — JOIN meta_fields f ON f.id = t.field_id  (field may be gone; FK cascade
 *                          already deleted such tombstones' target field — the JOIN stays load-
 *                          bearing for the window where the tombstone outlives the field row)
 *   4. F still a link    — f.type = 'link'      (retype is a bare UPDATE; row + FK survive)
 *   5. F not a mirror    — (f.property->>'mirrorOf') IS NULL  (spine invariant: a mirror never owns
 *                          a meta_links row — same skip the two outbound replays make structurally)
 *   6. Neighbour consent — (n.data->t.field_id) ? t.foreign_record_id  (Option A: only replay edges
 *                          N's OWN data still declares; a link the user removed inside the trash
 *                          window stays removed — replay is index CONVERGENCE, never new info)
 * plus the idempotency guard (meta_links has NO unique constraint on (field_id, record_id,
 * foreign_record_id) — the application layer is the only defence):
 *   7. NOT EXISTS an identical meta_links row (also kills the self-link double: a self-link is both
 *      outbound-replayed from the trash snapshot and inbound-captured; running AFTER the outbound
 *      replay, the guard sees the freshly inserted row and skips).
 * A fenced restore adds one more guard without changing legacy callers:
 *   8. F and N still belong to sheets in the caller's already-fenced participant set. A row that
 *      disappeared before fence entry and later reappeared on another sheet must not expand the lock set
 *      after global-order acquisition; it is skipped by the final INSERT predicate instead.
 *
 * ANCHOR QUERY SHAPE (design-lock §2): always `WHERE source_revision_id = $1 AND
 * reason = 'record_delete'` — NEVER filter by sheet_id (on record_delete rows it stores the DELETED
 * record's sheet while field_id/record_id belong to the NEIGHBOUR's sheet, routinely cross-sheet)
 * and NEVER by foreign_record_id (the anchor already scopes exactly one deletion's capture set).
 *
 * lock-exempt: record-undelete inbound edge replay — index convergence to the neighbour's own data;
 * no new information. (Design-lock §5: because of precondition 6, replay writes nothing N's data
 * does not already declare — no new access, no write to N.data, no revision for N.)
 */

import { isMultiOrgStrict } from '../org/multi-org-mode'
import { assertSheetReferences, CrossOrgReferenceError } from '../org/reference-wall'

type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number | null }>

/**
 * Both field and record undelete replay only the tombstones selected by their INSERT predicates.
 * Restrict the INSERT to the checked IDs in case another edge becomes eligible between statements.
 */
export async function checkedLinkTombstones(
  query: QueryFn,
  candidates: string,
  params: unknown[],
): Promise<string> {
  if (!isMultiOrgStrict()) return ''
  const { rows } = await query(
    `SELECT t.id,
            (SELECT sheet_id FROM meta_records WHERE id = t.record_id) AS source,
            (SELECT sheet_id FROM meta_records WHERE id = t.foreign_record_id) AS target,
            (SELECT sheet_id FROM meta_fields WHERE id = t.field_id) AS field
       ${candidates}`,
    params,
  )
  const ids: string[] = []
  const sheets = new Set<string>()
  for (const row of rows as Array<{ id: string; source: string | null; target: string | null; field: string | null }>) {
    if (!row.source || !row.target || !row.field) throw new CrossOrgReferenceError()
    ids.push(row.id)
    sheets.add(row.source).add(row.target).add(row.field)
  }
  const sheetIds = [...sheets]
  if (sheetIds[0]) await assertSheetReferences(query, { sheetId: sheetIds[0] }, sheetIds)
  params.push(ids)
  return ` AND t.id = ANY($${params.length}::uuid[])`
}

export interface InboundReplaySkips {
  /** N (the pointing record) no longer exists. */
  neighborGone: number
  /** F (the link field on N's sheet) was deleted inside the trash window. */
  fieldGone: number
  /** F still exists but was retyped away from 'link'. */
  fieldNotLink: number
  /** F is (now) the mirror side of a twoWay link — mirrors never own meta_links rows. */
  fieldMirror: number
  /** N's own data no longer lists R in F's cell (Option A: the user's removal wins). */
  neighborDeclined: number
  /** An identical edge exists, or a fenced restore sees an owner outside its pre-fenced participant set. */
  alreadyPresent: number
}

export interface InboundReplayResult {
  /** Edges actually inserted. */
  replayed: number
  /** Tombstone rows for this anchor that were NOT replayed, by first failing precondition. The
   *  breakdown is ADVISORY in a concurrent-drift window: downward drift folds into
   *  `alreadyPresent` (sum stays consistent with `total`); upward drift leaves a stale diagnostic
   *  label behind (sum may exceed `total` by the drift amount) — see RB15/RB17. */
  skipped: InboundReplaySkips
  /** TRUE tombstone-row count under the anchor, locked from the diagnostic's single snapshot —
   *  exact in both drift directions (NOT derived from replayed/skipped arithmetic). */
  total: number
}

export interface InboundReplayOptions {
  /** When supplied by a fenced restore, both live owners must remain inside the already-fenced set. */
  allowedParticipantSheetIds?: readonly string[]
}

export const EMPTY_INBOUND_REPLAY: InboundReplayResult = Object.freeze({
  replayed: 0,
  skipped: Object.freeze({
    neighborGone: 0,
    fieldGone: 0,
    fieldNotLink: 0,
    fieldMirror: 0,
    neighborDeclined: 0,
    alreadyPresent: 0,
  }) as InboundReplaySkips,
  total: 0,
})

/**
 * Replay one deletion's captured inbound edges. MUST run inside the caller's restore transaction,
 * strictly AFTER (a) the restored record row has been inserted into the records table and (b) the outbound-link
 * replay (guard 7 must see outbound rows). Never throws on a disqualified edge — each is skipped
 * individually and counted (design-lock C2: per-edge tolerance, not whole-restore failure).
 */
export async function replayInboundLinks(
  query: QueryFn,
  deleteRevisionId: string,
  opts?: InboundReplayOptions,
): Promise<InboundReplayResult> {
  const participantSheetIds = opts?.allowedParticipantSheetIds === undefined
    ? null
    : [...new Set(opts.allowedParticipantSheetIds)].sort()
  const participantParams = participantSheetIds === null
    ? [deleteRevisionId]
    : [deleteRevisionId, participantSheetIds]
  const participantDiagnosticGuard = participantSheetIds === null
    ? ''
    : "WHEN NOT (f.sheet_id = ANY($2::text[])) OR NOT (n.sheet_id = ANY($2::text[])) THEN 'alreadyPresent'"
  const participantInsertGuard = participantSheetIds === null
    ? ''
    : `AND f.sheet_id = ANY($2::text[])
        AND n.sheet_id = ANY($2::text[])`
  // Diagnostic pass: classify every anchor row by its FIRST failing precondition. Kept in exact
  // predicate lockstep with the INSERT below — RB12 mutations red both if they drift.
  const diag = await query(
    `SELECT
       CASE
         WHEN n.id IS NULL THEN 'neighborGone'
         WHEN f.id IS NULL THEN 'fieldGone'
         WHEN f.type <> 'link' THEN 'fieldNotLink'
         WHEN (f.property->>'mirrorOf') IS NOT NULL THEN 'fieldMirror'
         WHEN NOT ((n.data -> t.field_id) ? t.foreign_record_id) THEN 'neighborDeclined'
         ${participantDiagnosticGuard}
         WHEN EXISTS (
           SELECT 1 FROM meta_links ml
            WHERE ml.field_id = t.field_id
              AND ml.record_id = t.record_id
              AND ml.foreign_record_id = t.foreign_record_id
         ) THEN 'alreadyPresent'
         ELSE 'replayable'
       END AS verdict,
       count(*)::int AS n
     FROM meta_link_tombstones t
     LEFT JOIN meta_records n ON n.id = t.record_id
     LEFT JOIN meta_fields f ON f.id = t.field_id
     WHERE t.source_revision_id = $1 AND t.reason = 'record_delete'
     GROUP BY 1`,
    participantParams,
  )

  const skipped: InboundReplaySkips = {
    neighborGone: 0,
    fieldGone: 0,
    fieldNotLink: 0,
    fieldMirror: 0,
    neighborDeclined: 0,
    alreadyPresent: 0,
  }
  let replayable = 0
  for (const raw of diag.rows as Array<{ verdict: string; n: number }>) {
    if (raw.verdict === 'replayable') replayable = raw.n
    else if (raw.verdict in skipped) skipped[raw.verdict as keyof InboundReplaySkips] = raw.n
  }
  // TRUE anchor size, locked from the diagnostic's single snapshot (owner P2, upward-drift fix):
  // every anchor row lands in exactly one CASE bucket, so this sum counts each tombstone row once.
  // The anchor's tombstone set is stable across this function's two statements — rows are only ever
  // inserted at capture (the record is currently deleted; no concurrent capture for this anchor) and
  // only ever deleted by the retention sweep, whose floor keeps any group whose anchor still has a
  // live meta_records_trash row (ours does: the caller holds it FOR UPDATE until restore commits).
  const diagnosticTotal = replayable + Object.values(skipped).reduce((a, b) => a + b, 0)

  // The write: same anchor, all seven base guards plus the optional fenced-participant guard as INSERT
  // predicates. `id` mirrors the outbound replay's `lnk_<uuid>` shape ('lnk_' + 36 uuid chars = 40 ≤
  // its 50-char slice).
  const candidates = `FROM meta_link_tombstones t
       JOIN meta_records n ON n.id = t.record_id
       JOIN meta_fields f ON f.id = t.field_id
      WHERE t.source_revision_id = $1
        AND t.reason = 'record_delete'
        AND f.type = 'link'
        AND (f.property->>'mirrorOf') IS NULL
        AND (n.data -> t.field_id) ? t.foreign_record_id
        ${participantInsertGuard}
        AND NOT EXISTS (
          SELECT 1 FROM meta_links ml
           WHERE ml.field_id = t.field_id
             AND ml.record_id = t.record_id
             AND ml.foreign_record_id = t.foreign_record_id
        )`
  const checked = await checkedLinkTombstones(query, candidates, participantParams)
  const ins = await query(
    `INSERT INTO meta_links (id, field_id, record_id, foreign_record_id)
     SELECT 'lnk_' || gen_random_uuid(), t.field_id, t.record_id, t.foreign_record_id
       ${candidates}${checked}`,
    participantParams,
  )

  const replayed = ins.rowCount ?? 0
  // Diagnostic/INSERT drift tripwire — HONEST SEMANTICS, not a correctness net (do not extend this to
  // "fix" the count; it is deliberately a same-day characterization, see NIT-1 in the absorption audit):
  // the diagnostic query above and the write below are two SEPARATE statements, each its own READ
  // COMMITTED snapshot. A caller without the optional multi-sheet restore fence only holds a row lock on
  // the deleted record's OWN trash row (serializing concurrent restores of THAT record), not the neighbour
  // or field rows this function reads. In that legacy/flag-off posture, a genuinely concurrent write to a
  // neighbour's cell (or a field retype/mirror flip) landing in the gap can flip a row's classification:
  // the diagnostic counts it one way, the write — evaluating every precondition fresh, at its own later
  // instant — resolves it another way. `replayed` (this statement's actual row count) is always the
  // truth for what got written; when it disagrees with the diagnostic's `replayable` count, the
  // shortfall is folded into `alreadyPresent` as a catch-all "something changed between the two
  // statements" bucket — it is a best-effort label, not necessarily the row's real disqualifying
  // precondition. This can never cause a wrong WRITE (the write's own predicates are re-checked in that
  // same statement against the then-current data, so it can never insert a row a live precondition
  // disqualifies, and the NOT EXISTS guard rejects any duplicate already visible in that statement's
  // snapshot — rows the SAME statement is inserting are invisible to it, so a pre-existing duplicate
  // tombstone pair replays as a faithful pair, see RB16) — it only means the `skipped` breakdown's
  // LABEL is advisory in this narrow race window, not an exact ledger of each row's disqualifying
  // reason.
  if (replayed !== replayable) {
    skipped.alreadyPresent += Math.max(0, replayable - replayed)
  }
  // The `total` CONTRACT (owner P2, R9 fix-forward, both drift directions): total is the TRUE
  // number of tombstone rows under the anchor — `diagnosticTotal`, locked from the diagnostic's
  // single snapshot above — NEVER derived from replayed/skipped arithmetic. Deriving it breaks in
  // both directions: pre-fold it under-counted downward drift to 0 (breaking the downstream
  // `recoverable: total > 0` in record-service.ts); summed post-fold it OVER-counts upward drift
  // (diag says neighborDeclined=1, neighbour re-consents in the gap, write inserts ⇒ replayed=1
  // while the stale label still says 1 ⇒ a derived total of 2 for a 1-tombstone anchor — RB17).
  // Accounting honesty: in DOWNWARD drift the fold above keeps replayed + sum(skipped) === total;
  // in UPWARD drift the stale diagnostic label cannot be attributed away, so replayed +
  // sum(skipped) may EXCEED total by the drift amount — the per-bucket breakdown is advisory in a
  // drift window (RB15/RB17); `total` and `replayed` are always exact.
  const total = diagnosticTotal
  return { replayed, skipped, total }
}

/** C7 flag gate: default OFF — off means today's restore behavior byte-for-byte. */
export function isRecordUndeleteInboundEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MULTITABLE_ENABLE_RECORD_UNDELETE_INBOUND === 'true'
}
