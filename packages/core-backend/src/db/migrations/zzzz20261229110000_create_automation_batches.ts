import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  // A rule can disappear while its batch is waiting. Keep the original id for cancellation and audit.
  await sql`
    CREATE TABLE meta_automation_batches (
      id uuid PRIMARY KEY,
      sheet_id text NOT NULL REFERENCES meta_sheets(id) ON DELETE CASCADE,
      rule_id text NOT NULL,
      action_key text NOT NULL,
      action_type text NOT NULL CHECK (action_type IN ('send_notification','send_dingtalk_person_message')),
      status text NOT NULL DEFAULT 'open'
        CHECK (status IN ('open','sealed','sending','sent','partly','failed','cancelled','unknown')),
      opened_at timestamptz NOT NULL DEFAULT statement_timestamp(),
      due_at timestamptz NOT NULL,
      row_count integer NOT NULL DEFAULT 0 CHECK (row_count BETWEEN 0 AND 500),
      attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      next_attempt_at timestamptz,
      lease_token uuid,
      lease_until timestamptz,
      reason text,
      sent_count integer NOT NULL DEFAULT 0,
      failed_count integer NOT NULL DEFAULT 0,
      skipped_count integer NOT NULL DEFAULT 0,
      unknown_count integer NOT NULL DEFAULT 0,
      finished_at timestamptz,
      purge_at timestamptz,
      CHECK ((status = 'sending') = (lease_until IS NOT NULL AND lease_token IS NOT NULL))
    );
    CREATE UNIQUE INDEX meta_automation_batches_open ON meta_automation_batches(sheet_id,rule_id,action_key)
      WHERE status = 'open';
    CREATE INDEX meta_automation_batches_due ON meta_automation_batches(due_at) WHERE status = 'open';
    CREATE INDEX meta_automation_batches_ready ON meta_automation_batches
      ((status='sending'), (coalesce(lease_until,next_attempt_at,due_at)), id)
      WHERE status IN ('sealed','sending');
    CREATE INDEX meta_automation_batches_sheet ON meta_automation_batches(sheet_id);
    CREATE INDEX meta_automation_batches_purge ON meta_automation_batches(purge_at) WHERE purge_at IS NOT NULL;

    -- One entry per match preserves every replay key, including repeated changes to one record.
    -- A hard delete clears the live reference, so restoring the same id cannot revive a link.
    CREATE TABLE meta_automation_batch_rows (
      batch_id uuid NOT NULL REFERENCES meta_automation_batches(id) ON DELETE CASCADE,
      record_id text NOT NULL,
      live_record_id text REFERENCES meta_records(id) ON DELETE SET NULL,
      root_hash text PRIMARY KEY,
      event_hash text UNIQUE,
      CHECK (live_record_id IS NULL OR live_record_id = record_id)
    );
    CREATE INDEX meta_automation_batch_rows_batch ON meta_automation_batch_rows(batch_id,record_id);
    CREATE INDEX meta_automation_batch_rows_live ON meta_automation_batch_rows(live_record_id);

    CREATE TABLE meta_automation_batch_deliveries (
      id uuid PRIMARY KEY,
      batch_id uuid NOT NULL REFERENCES meta_automation_batches(id) ON DELETE CASCADE,
      recipient_id text NOT NULL,
      view_id text NOT NULL,
      status text NOT NULL CHECK (status IN ('skipped','attempted','sent','failed','unknown')),
      reason text,
      created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
      expires_at timestamptz NOT NULL DEFAULT statement_timestamp() + interval '90 days',
      UNIQUE (batch_id,recipient_id)
    );
    CREATE INDEX meta_automation_batch_deliveries_expires ON meta_automation_batch_deliveries(expires_at);

    CREATE TABLE meta_automation_batch_delivery_rows (
      delivery_id uuid NOT NULL REFERENCES meta_automation_batch_deliveries(id) ON DELETE CASCADE,
      record_id text NOT NULL,
      live_record_id text REFERENCES meta_records(id) ON DELETE SET NULL,
      PRIMARY KEY (delivery_id,record_id),
      CHECK (live_record_id IS NULL OR live_record_id = record_id)
    );
    CREATE INDEX meta_automation_batch_delivery_rows_live ON meta_automation_batch_delivery_rows(live_record_id);
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Never discard a queued send, an issued link or its replay protection on a rollback.
  await sql`
    DO $$
    BEGIN
      LOCK TABLE automation_rules IN SHARE MODE;
      LOCK TABLE meta_automation_batches, meta_automation_batch_rows,
        meta_automation_batch_deliveries, meta_automation_batch_delivery_rows IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM automation_rules
          WHERE action_config::jsonb ? 'mergeRows' OR jsonb_path_exists(actions::jsonb, '$[*].config.mergeRows')) THEN
        RAISE EXCEPTION 'AUTOMATION_MERGE_RULES_PRESENT' USING ERRCODE = '55000';
      END IF;
      IF EXISTS (SELECT 1 FROM meta_automation_batches) THEN
        RAISE EXCEPTION 'AUTOMATION_BATCHES_PRESENT' USING ERRCODE = '55000';
      END IF;
      DROP TABLE meta_automation_batch_delivery_rows, meta_automation_batch_deliveries,
        meta_automation_batch_rows, meta_automation_batches;
    END $$;
  `.execute(db)
}
