import type { Kysely } from 'kysely'
import { sql } from 'kysely'

/**
 * Attendance org isolation, slice AOI-0: the three tables of shadow v2
 * (`plugins/plugin-attendance/lib/attendance-session-org-shadow.cjs`, env
 * `ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1=shadow`).
 *
 * - counters: the evidence for "clean". One row per UTC day x route family x closed-category
 *   fingerprint x outcome; `count` only ever grows by the flushed increment.
 * - samples: written only for non-trivial requests, at most one per day x route family x user x
 *   fingerprint x membership relation (row_org_membership, subject_membership: closed words; the
 *   unique index backs the writer's ON CONFLICT DO NOTHING, on exactly these columns). Bucketed
 *   membership counts and closed words only: no org id is stored anywhere in these tables.
 * - runs: one heartbeat marker per activation in shadow mode. Nothing closes a run; a run whose last
 *   beat is more than three flush intervals old has ended. `started_at` is the activation (written by
 *   the first durable beat, back-dated by the local time elapsed since the activation);
 *   `first_flush_at` the first durable beat; `last_flush_at` the last one; `drained_through` the
 *   time through which every counter increment of the run is durable (a replayed batch never moves it
 *   past increments still in memory); `beats_missed` how many beats were skipped or failed before the
 *   last durable one. `samples_in_flight_keys` holds, per UTC day x route family, the samples still in
 *   flight when the last beat froze its batch, so that started = written + duplicate + failed +
 *   abandoned + in flight holds exactly. `last_applied_seq` is the sequence of the last counter batch
 *   this run applied: a batch is applied only when its sequence is higher, in the heartbeat
 *   transaction, so a batch replayed after a lost COMMIT acknowledgement is not counted twice.
 *
 * The plugin activates whether or not these tables exist: in mode off it never touches them, and in
 * shadow mode a failed write is one throttled, values-free log line. The old
 * `attendance_org_resolution_shadow` table is left as it is; shadow v2 no longer writes it.
 * Retention (G7) is an owner gate and is not implemented here; `created_at` / `updated_at` exist so
 * that the retention slice can delete in batches.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS attendance_session_org_shadow_counters (
      day date NOT NULL,
      route_family text NOT NULL,
      fingerprint text NOT NULL,
      outcome text NOT NULL,
      categories jsonb NOT NULL DEFAULT '{}'::jsonb,
      count bigint NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT attendance_session_org_shadow_counters_pkey
        PRIMARY KEY (day, route_family, fingerprint, outcome),
      CONSTRAINT attendance_session_org_shadow_counters_outcome_check CHECK (outcome IN (
        'attempted', 'trivial', 'deduped', 'dropped', 'started', 'written', 'duplicate', 'failed', 'abandoned',
        'reached'
      )),
      CONSTRAINT attendance_session_org_shadow_counters_count_check CHECK (count >= 0)
    )
  `.execute(db)

  await sql`
    CREATE TABLE IF NOT EXISTS attendance_session_org_shadow_samples (
      day date NOT NULL,
      route_family text NOT NULL,
      user_id text NOT NULL,
      fingerprint text NOT NULL,
      categories jsonb NOT NULL,
      membership_bucket text NOT NULL,
      non_shared_membership_bucket text NOT NULL,
      target_source text NOT NULL,
      row_org_membership text NOT NULL,
      subject_membership text NOT NULL,
      run_id uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT attendance_session_org_shadow_samples_membership_bucket_check
        CHECK (membership_bucket IN ('0', '1', '2+')),
      CONSTRAINT attendance_session_org_shadow_samples_non_shared_bucket_check
        CHECK (non_shared_membership_bucket IN ('0', '1', '2+')),
      CONSTRAINT attendance_session_org_shadow_samples_target_source_check
        CHECK (target_source IN ('claim', 'fallback', 'none')),
      CONSTRAINT attendance_session_org_shadow_samples_row_membership_check
        CHECK (row_org_membership IN ('na', 'member', 'non_member')),
      CONSTRAINT attendance_session_org_shadow_samples_subject_membership_check
        CHECK (subject_membership IN ('na', 'member', 'non_member'))
    )
  `.execute(db)
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS attendance_session_org_shadow_samples_identity_uq
      ON attendance_session_org_shadow_samples
        (day, route_family, user_id, fingerprint, row_org_membership, subject_membership)
  `.execute(db)
  await sql`
    CREATE INDEX IF NOT EXISTS attendance_session_org_shadow_samples_created_at_idx
      ON attendance_session_org_shadow_samples (created_at)
  `.execute(db)

  await sql`
    CREATE TABLE IF NOT EXISTS attendance_session_org_shadow_runs (
      run_id uuid PRIMARY KEY,
      started_at timestamptz NOT NULL,
      first_flush_at timestamptz NOT NULL,
      last_flush_at timestamptz NOT NULL,
      drained_through timestamptz NOT NULL,
      flush_interval_ms integer NOT NULL,
      flush_count bigint NOT NULL,
      beats_missed bigint NOT NULL DEFAULT 0,
      dedupe_capacity integer NOT NULL,
      sample_cap integer NOT NULL,
      samples_in_flight integer NOT NULL DEFAULT 0,
      samples_in_flight_keys jsonb NOT NULL DEFAULT '[]'::jsonb,
      last_applied_seq bigint NOT NULL DEFAULT 0,
      CONSTRAINT attendance_session_org_shadow_runs_interval_check CHECK (flush_interval_ms > 0),
      CONSTRAINT attendance_session_org_shadow_runs_seq_check CHECK (last_applied_seq >= 0),
      CONSTRAINT attendance_session_org_shadow_runs_beats_missed_check CHECK (beats_missed >= 0),
      CONSTRAINT attendance_session_org_shadow_runs_in_flight_check CHECK (samples_in_flight >= 0),
      CONSTRAINT attendance_session_org_shadow_runs_in_flight_keys_check
        CHECK (jsonb_typeof(samples_in_flight_keys) = 'array'),
      -- Both written by the same INSERT, with one now(). No check ties them to later beats: a database
      -- clock stepped back must not make every later beat fail.
      CONSTRAINT attendance_session_org_shadow_runs_start_check CHECK (started_at <= first_flush_at)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('attendance_session_org_shadow_runs').ifExists().execute()
  await db.schema.dropTable('attendance_session_org_shadow_samples').ifExists().execute()
  await db.schema.dropTable('attendance_session_org_shadow_counters').ifExists().execute()
}
