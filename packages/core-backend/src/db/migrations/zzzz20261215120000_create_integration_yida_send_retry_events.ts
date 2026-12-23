import { sql, type Kysely } from 'kysely'

// #7251. Keep the original admission, grant, execution digest and all CREATE fences.
// Its immutable admission identifies the exact actor, ledger and original submission.
// The only successor is an explicit, one-use authorization for that same sealed row.
export const YIDA_SEND_RETRY_EVENTS_UP_SQL = `
CREATE TABLE IF NOT EXISTS integration_yida_send_retry_events (
  admission_id TEXT NOT NULL REFERENCES integration_yida_send_admissions(id) ON DELETE RESTRICT,
  event TEXT NOT NULL CHECK (event IN ('token_failed', 'retry_authorized')),
  predecessor TEXT,
  submission_id TEXT NOT NULL CHECK (length(submission_id) BETWEEN 1 AND 128),
  actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (admission_id, event),
  UNIQUE (admission_id, submission_id),
  CHECK ((event = 'token_failed' AND predecessor IS NULL) OR
         (event = 'retry_authorized' AND predecessor IS NOT NULL AND predecessor = 'token_failed')),
  FOREIGN KEY (admission_id, predecessor) REFERENCES integration_yida_send_retry_events(admission_id, event) ON DELETE RESTRICT
);
DROP TRIGGER IF EXISTS trg_yida_send_retry_events_immutable ON integration_yida_send_retry_events;
CREATE TRIGGER trg_yida_send_retry_events_immutable BEFORE INSERT OR UPDATE OR DELETE ON integration_yida_send_retry_events
  FOR EACH ROW EXECUTE FUNCTION integration_yida_send_approval_immutable_guard();
DROP TRIGGER IF EXISTS trg_yida_send_retry_events_truncate ON integration_yida_send_retry_events;
CREATE TRIGGER trg_yida_send_retry_events_truncate BEFORE TRUNCATE ON integration_yida_send_retry_events
  FOR EACH STATEMENT EXECUTE FUNCTION integration_yida_send_approval_immutable_guard();
REVOKE ALL ON TABLE integration_yida_send_retry_events FROM PUBLIC;
`

export const YIDA_SEND_RETRY_EVENTS_DOWN_SQL = `
DO $yida_retry_down$
BEGIN
  IF to_regclass('integration_yida_send_retry_events') IS NOT NULL THEN
    LOCK TABLE integration_yida_send_retry_events IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM integration_yida_send_retry_events) THEN
      RAISE EXCEPTION 'YIDA_SEND_RETRY_EVENTS_PRESENT' USING ERRCODE = '55000';
    END IF;
    DROP TABLE integration_yida_send_retry_events;
  END IF;
END;
$yida_retry_down$;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_SEND_RETRY_EVENTS_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_SEND_RETRY_EVENTS_DOWN_SQL).execute(db)
}
