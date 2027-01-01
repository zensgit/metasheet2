import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  // Keep delivery history independent of approval archival. The worker rechecks
  // the instance, audit record, recipient and original seat before sending.
  await sql`
    CREATE TABLE approval_personal_notices (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id text NOT NULL CHECK (org_id ~ '[^[:space:]]'),
      instance_id text NOT NULL CHECK (instance_id ~ '[^[:space:]]'),
      instance_version integer NOT NULL CHECK (instance_version >= 0),
      record_id bigint NOT NULL CHECK (record_id > 0),
      recipient_user_id text NOT NULL CHECK (recipient_user_id ~ '[^[:space:]]'),
      assignment_id uuid,
      kind text NOT NULL CHECK (kind IN ('remind', 'approved', 'rejected', 'revoked', 'cancelled')),
      channel text NOT NULL CHECK (channel IN ('dingtalk', 'wecom')),
      status text NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'preparing', 'sending', 'sent', 'skipped', 'failed', 'outcome_unknown')
      ),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz GENERATED ALWAYS AS
        (CASE WHEN status IN ('sent', 'skipped', 'failed', 'outcome_unknown') THEN updated_at END) STORED,
      reason text CHECK (reason IN ('stale', 'ineligible', 'disabled', 'unavailable', 'rejected', 'uncertain')),
      CHECK ((kind = 'remind') = (assignment_id IS NOT NULL)),
      UNIQUE (record_id, recipient_user_id)
    )
  `.execute(db)
  await sql`
    CREATE UNIQUE INDEX approval_personal_notices_outcome
      ON approval_personal_notices (instance_id, instance_version) WHERE kind <> 'remind'
  `.execute(db)
  await sql`
    CREATE INDEX approval_personal_notices_due
      ON approval_personal_notices (next_attempt_at, id) WHERE status = 'pending'
  `.execute(db)
  await sql`
    CREATE INDEX approval_personal_notices_stale
      ON approval_personal_notices (updated_at, id) WHERE status IN ('preparing', 'sending')
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE approval_personal_notices IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM approval_personal_notices) THEN
        RAISE EXCEPTION 'APPROVAL_PERSONAL_NOTICES_PRESENT' USING ERRCODE = '55000';
      END IF;
      DROP TABLE approval_personal_notices;
    END $$;
  `.execute(db)
}
