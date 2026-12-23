import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE stock_prep_row_handoffs ADD COLUMN completion_cc jsonb;
    CREATE TABLE stock_prep_row_handoff_flows (
      id uuid PRIMARY KEY,
      batch_id uuid NOT NULL REFERENCES stock_prep_row_handoffs(id),
      actor_id text NOT NULL,
      phase text NOT NULL CHECK (phase IN ('entry','completion_cc')),
      attempt_no integer NOT NULL CHECK (attempt_no > 0),
      config jsonb NOT NULL,
      form_data jsonb NOT NULL,
      template_id uuid NOT NULL,
      template_version_id uuid,
      published_definition_id uuid,
      instance_id text UNIQUE REFERENCES approval_instances(id),
      status text NOT NULL CHECK (status IN ('creating','pending','released','returned','blocked','completed')),
      error_code text,
      evidence_record_id bigint REFERENCES approval_records(id),
      next_check_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now(),
      changed_at timestamptz NOT NULL DEFAULT now(),
      CHECK (status = 'blocked' OR (template_version_id IS NOT NULL AND published_definition_id IS NOT NULL)),
      UNIQUE (batch_id,phase,attempt_no)
    );
    CREATE UNIQUE INDEX stock_prep_handoff_flow_in_flight ON stock_prep_row_handoff_flows(batch_id,phase)
      WHERE status IN ('creating','pending');
    CREATE INDEX stock_prep_handoff_flow_check ON stock_prep_row_handoff_flows(next_check_at,id)
      WHERE status IN ('creating','pending');
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    LOCK TABLE stock_prep_row_handoff_flows IN ACCESS EXCLUSIVE MODE;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM stock_prep_row_handoff_flows) OR EXISTS
        (SELECT 1 FROM stock_prep_row_handoffs WHERE completion_cc IS NOT NULL) THEN
        RAISE EXCEPTION 'Cannot downgrade after a stock-preparation handoff has a configured flow';
      END IF;
    END $$;
    DROP TABLE stock_prep_row_handoff_flows;
    ALTER TABLE stock_prep_row_handoffs DROP COLUMN completion_cc;
  `.execute(db)
}
