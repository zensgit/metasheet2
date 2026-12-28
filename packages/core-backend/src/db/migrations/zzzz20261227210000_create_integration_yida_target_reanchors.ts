import { sql, type Kysely } from 'kysely'

// The approved target remains the first credential binding. Each successor
// records one generation change without exposing the sealed attestation.
export const YIDA_TARGET_REANCHORS_UP_SQL = `
CREATE TABLE integration_yida_target_reanchors (
  target_ref TEXT NOT NULL REFERENCES integration_yida_approved_target(target_ref) ON DELETE RESTRICT,
  credential_ref TEXT NOT NULL REFERENCES integration_yida_credential_materials(credential_ref) ON DELETE RESTRICT,
  old_generation INTEGER NOT NULL CHECK (old_generation >= 1),
  new_generation INTEGER NOT NULL CHECK (new_generation >= 2),
  command_id TEXT NOT NULL UNIQUE CHECK (command_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 128),
  workspace_id TEXT CHECK (workspace_id IS NULL),
  owner_id TEXT NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 128),
  actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
  evidence_encrypted TEXT NOT NULL CHECK (evidence_encrypted LIKE 'enc:%' AND octet_length(evidence_encrypted) BETWEEN 5 AND 262144),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (target_ref, new_generation),
  CHECK (old_generation = new_generation - 1)
);
CREATE TRIGGER trg_yida_target_reanchors_immutable BEFORE INSERT OR UPDATE OR DELETE
  ON integration_yida_target_reanchors FOR EACH ROW
  EXECUTE FUNCTION integration_yida_approved_target_immutable_guard();
CREATE TRIGGER trg_yida_target_reanchors_truncate BEFORE TRUNCATE
  ON integration_yida_target_reanchors FOR EACH STATEMENT
  EXECUTE FUNCTION integration_yida_approved_target_immutable_guard();
REVOKE ALL ON TABLE integration_yida_target_reanchors FROM PUBLIC;
`

export const YIDA_TARGET_REANCHORS_DOWN_SQL = `
DO $$
BEGIN
  LOCK TABLE integration_yida_target_reanchors IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM integration_yida_target_reanchors) THEN
    RAISE EXCEPTION 'YIDA_TARGET_REANCHORS_PRESENT' USING ERRCODE = '55000';
  END IF;
  DROP TABLE integration_yida_target_reanchors;
END;
$$;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_TARGET_REANCHORS_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_TARGET_REANCHORS_DOWN_SQL).execute(db)
}
