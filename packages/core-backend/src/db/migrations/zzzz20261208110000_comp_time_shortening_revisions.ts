import type { Kysely } from 'kysely'
import { sql } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE approval_rounds DROP CONSTRAINT approval_rounds_kind_check`.execute(db)
  await sql`ALTER TABLE approval_rounds ADD CONSTRAINT approval_rounds_kind_check CHECK (kind IN ('cancel','comp_time_shorten'))`.execute(db)
  await sql`ALTER TABLE attendance_document_revisions
    ADD COLUMN revision_kind text,
    ADD COLUMN request_id uuid REFERENCES attendance_requests(id),
    ADD COLUMN source_revision_id uuid,
    ADD COLUMN round_id text REFERENCES approval_rounds(id),
    ADD COLUMN content_snapshot jsonb,
    ADD COLUMN source_fingerprint text,
    ADD COLUMN is_effective boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT acs_revision_kind CHECK (revision_kind IS NULL OR revision_kind IN ('baseline','comp_time_shortening')),
    ADD CONSTRAINT acs_revision_content CHECK (revision_kind IS NULL OR
      (request_id IS NOT NULL AND document_id=request_id::text AND content_snapshot IS NOT NULL AND source_fingerprint IS NOT NULL)),
    ADD CONSTRAINT acs_revision_effective CHECK (NOT is_effective OR status='applied'),
    ADD CONSTRAINT acs_revision_shape CHECK (revision_kind IS NULL OR
      (source_fingerprint ~ '^[a-f0-9]{64}$' AND fingerprint ~ '^[a-f0-9]{64}$' AND
       ((revision_kind='baseline' AND source_revision_id IS NULL AND round_id IS NULL)
        OR (revision_kind='comp_time_shortening' AND source_revision_id IS NOT NULL AND round_id IS NOT NULL)))),
    ADD CONSTRAINT acs_revision_org_document_id UNIQUE (org_id,document_id,id),
    ADD CONSTRAINT acs_revision_source FOREIGN KEY (org_id,document_id,source_revision_id)
      REFERENCES attendance_document_revisions(org_id,document_id,id)`.execute(db)
  await sql`CREATE UNIQUE INDEX acs_revision_effective ON attendance_document_revisions(org_id,document_id) WHERE is_effective`.execute(db)
  await sql`CREATE UNIQUE INDEX acs_revision_baseline ON attendance_document_revisions(org_id,document_id) WHERE revision_kind='baseline'`.execute(db)
  await sql`CREATE UNIQUE INDEX acs_revision_round ON attendance_document_revisions(round_id) WHERE round_id IS NOT NULL`.execute(db)
  await sql`CREATE UNIQUE INDEX acs_revision_pending ON attendance_document_revisions(org_id,request_id)
    WHERE revision_kind='comp_time_shortening' AND status='pending'`.execute(db)
  await sql`CREATE TABLE attendance_comp_time_shortening_commands (
    org_id text NOT NULL, operation_id uuid NOT NULL, request_id uuid NOT NULL REFERENCES attendance_requests(id),
    actor_id text NOT NULL, action text NOT NULL CHECK(action IN ('launch','approve','reject')),
    fingerprint text NOT NULL, response_snapshot jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(org_id,operation_id))`.execute(db)
  await sql`CREATE TABLE attendance_comp_time_shortening_receipts (
    id uuid PRIMARY KEY, org_id text NOT NULL, request_id uuid NOT NULL REFERENCES attendance_requests(id),
    revision_id uuid NOT NULL REFERENCES attendance_document_revisions(id),
    deduction_event_id uuid NOT NULL REFERENCES attendance_leave_balance_events(id),
    balance_id uuid NOT NULL REFERENCES attendance_leave_balances(id),
    returned_minutes integer NOT NULL CHECK(returned_minutes>=0),
    expired_minutes integer NOT NULL CHECK(expired_minutes>=0),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK(returned_minutes+expired_minutes>0), UNIQUE(revision_id,deduction_event_id))`.execute(db)
  await sql`CREATE FUNCTION acs_revision_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP='DELETE' THEN RAISE EXCEPTION 'COMP_TIME_SHORTENING_REVISION_IMMUTABLE'; END IF;
    IF ROW(NEW.id,NEW.org_id,NEW.document_id,NEW.revision_id,NEW.operation_id,NEW.fingerprint,
      NEW.revision_kind,NEW.request_id,NEW.source_revision_id,NEW.round_id,NEW.content_snapshot,NEW.source_fingerprint)
      IS DISTINCT FROM ROW(OLD.id,OLD.org_id,OLD.document_id,OLD.revision_id,OLD.operation_id,OLD.fingerprint,
      OLD.revision_kind,OLD.request_id,OLD.source_revision_id,OLD.round_id,OLD.content_snapshot,OLD.source_fingerprint)
      THEN RAISE EXCEPTION 'COMP_TIME_SHORTENING_REVISION_IMMUTABLE'; END IF;
    RETURN NEW;
  END $$`.execute(db)
  await sql`CREATE TRIGGER acs_revision_immutable BEFORE UPDATE OR DELETE ON attendance_document_revisions
    FOR EACH ROW WHEN (OLD.revision_kind IS NOT NULL) EXECUTE FUNCTION acs_revision_immutable()`.execute(db)
  await sql`CREATE FUNCTION acs_revision_binding() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.revision_kind IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM attendance_requests ar WHERE ar.id=NEW.request_id AND ar.org_id=NEW.org_id
        AND NEW.document_id=ar.id::text AND (NEW.revision_kind='baseline' OR EXISTS (
          SELECT 1 FROM approval_rounds r WHERE r.id=NEW.round_id AND r.document_id=ar.approval_instance_id
            AND r.kind='comp_time_shorten')))
    THEN RAISE EXCEPTION 'COMP_TIME_SHORTENING_REVISION_BINDING_INVALID'; END IF;
    RETURN NEW;
  END $$`.execute(db)
  await sql`CREATE TRIGGER acs_revision_binding BEFORE INSERT ON attendance_document_revisions
    FOR EACH ROW EXECUTE FUNCTION acs_revision_binding()`.execute(db)
  await sql`CREATE FUNCTION acs_receipt_binding() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'COMP_TIME_SHORTENING_RECEIPT_IMMUTABLE'; END IF;
    IF NOT EXISTS (SELECT 1 FROM attendance_document_revisions rev
      JOIN attendance_requests ar ON ar.id=rev.request_id AND ar.org_id=rev.org_id
      JOIN attendance_leave_balance_events e ON e.id=NEW.deduction_event_id
        AND e.org_id=rev.org_id AND e.user_id=ar.user_id AND e.source_id=ar.id::text
        AND e.event_type='deduct' AND e.balance_id=NEW.balance_id
      JOIN attendance_leave_balances b ON b.id=e.balance_id AND b.org_id=e.org_id
        AND b.user_id=e.user_id AND b.leave_type_code='comp_time'
      WHERE rev.id=NEW.revision_id AND rev.org_id=NEW.org_id AND rev.request_id=NEW.request_id
        AND rev.revision_kind='comp_time_shortening'
        AND NEW.returned_minutes+NEW.expired_minutes+COALESCE((
          SELECT sum(existing.returned_minutes+existing.expired_minutes)
          FROM attendance_comp_time_shortening_receipts existing
          WHERE existing.deduction_event_id=e.id),0)<=-e.delta_minutes)
    THEN RAISE EXCEPTION 'COMP_TIME_SHORTENING_RECEIPT_BINDING_INVALID'; END IF;
    RETURN NEW;
  END $$`.execute(db)
  await sql`CREATE TRIGGER acs_receipt_binding BEFORE INSERT OR UPDATE OR DELETE ON attendance_comp_time_shortening_receipts
    FOR EACH ROW EXECUTE FUNCTION acs_receipt_binding()`.execute(db)
  await sql`CREATE FUNCTION acs_commands_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'COMP_TIME_SHORTENING_COMMAND_IMMUTABLE'; END $$`.execute(db)
  await sql`CREATE TRIGGER acs_commands_immutable BEFORE UPDATE OR DELETE ON attendance_comp_time_shortening_commands
    FOR EACH ROW EXECUTE FUNCTION acs_commands_immutable()`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DO $$ BEGIN
    IF EXISTS(SELECT 1 FROM approval_rounds WHERE kind='comp_time_shorten')
      OR EXISTS(SELECT 1 FROM attendance_document_revisions WHERE revision_kind IS NOT NULL)
      OR EXISTS(SELECT 1 FROM attendance_comp_time_shortening_commands)
      OR EXISTS(SELECT 1 FROM attendance_comp_time_shortening_receipts)
    THEN RAISE EXCEPTION 'COMP_TIME_SHORTENING_ROLLBACK_DATA_PRESENT'; END IF;
  END $$`.execute(db)
  await sql`DROP TRIGGER acs_revision_immutable ON attendance_document_revisions`.execute(db)
  await sql`DROP FUNCTION acs_revision_immutable()`.execute(db)
  await sql`DROP TRIGGER acs_revision_binding ON attendance_document_revisions`.execute(db)
  await sql`DROP FUNCTION acs_revision_binding()`.execute(db)
  await sql`DROP TABLE attendance_comp_time_shortening_receipts`.execute(db)
  await sql`DROP FUNCTION acs_receipt_binding()`.execute(db)
  await sql`DROP TABLE attendance_comp_time_shortening_commands`.execute(db)
  await sql`DROP FUNCTION acs_commands_immutable()`.execute(db)
  await sql`DROP INDEX acs_revision_effective`.execute(db)
  await sql`DROP INDEX acs_revision_baseline`.execute(db)
  await sql`DROP INDEX acs_revision_round`.execute(db)
  await sql`DROP INDEX acs_revision_pending`.execute(db)
  await sql`ALTER TABLE attendance_document_revisions
    DROP CONSTRAINT acs_revision_source, DROP CONSTRAINT acs_revision_org_document_id,
    DROP CONSTRAINT acs_revision_effective, DROP CONSTRAINT acs_revision_content, DROP CONSTRAINT acs_revision_kind, DROP CONSTRAINT acs_revision_shape,
    DROP COLUMN is_effective, DROP COLUMN source_fingerprint, DROP COLUMN content_snapshot,
    DROP COLUMN round_id, DROP COLUMN source_revision_id, DROP COLUMN request_id, DROP COLUMN revision_kind`.execute(db)
  await sql`ALTER TABLE approval_rounds DROP CONSTRAINT approval_rounds_kind_check`.execute(db)
  await sql`ALTER TABLE approval_rounds ADD CONSTRAINT approval_rounds_kind_check CHECK (kind IN ('cancel'))`.execute(db)
}
