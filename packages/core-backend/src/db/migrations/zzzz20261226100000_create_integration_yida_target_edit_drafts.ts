import { sql, type Kysely } from 'kysely'

// #7066: a blank target_ref identifies the editor's “new target” draft, before registration.
// A draft is independent of the slot initialization and never grants permission to send.
export const YIDA_TARGET_EDIT_DRAFTS_DOWN_REFUSED_CODE = 'YIDA_TARGET_EDIT_DRAFT_ROWS_PRESENT'

export const YIDA_TARGET_EDIT_DRAFTS_UP_SQL = `
CREATE TABLE IF NOT EXISTS integration_yida_target_edit_drafts (
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 128),
  owner_id TEXT NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 128),
  sheet_id TEXT NOT NULL CHECK (length(sheet_id) BETWEEN 1 AND 128 AND sheet_id = btrim(sheet_id) AND sheet_id !~ '[[:cntrl:]]'),
  target_ref TEXT NOT NULL CHECK (target_ref = '' OR target_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  payload_encrypted TEXT NOT NULL CHECK (length(payload_encrypted) BETWEEN 5 AND 1048576 AND payload_encrypted LIKE 'enc:%'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, owner_id, sheet_id, target_ref)
);
CREATE INDEX IF NOT EXISTS idx_integration_yida_target_edit_drafts_updated
  ON integration_yida_target_edit_drafts (tenant_id, updated_at);
REVOKE ALL ON TABLE integration_yida_target_edit_drafts FROM PUBLIC;
`

export const YIDA_TARGET_EDIT_DRAFTS_DOWN_SQL = `
DO $yida_target_edit_drafts_down$
BEGIN
  IF to_regclass('integration_yida_target_edit_drafts') IS NOT NULL THEN
    LOCK TABLE integration_yida_target_edit_drafts IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM integration_yida_target_edit_drafts) THEN
      RAISE EXCEPTION '${YIDA_TARGET_EDIT_DRAFTS_DOWN_REFUSED_CODE}' USING ERRCODE = '55000';
    END IF;
    DROP TABLE integration_yida_target_edit_drafts;
  END IF;
END;
$yida_target_edit_drafts_down$;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_TARGET_EDIT_DRAFTS_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_TARGET_EDIT_DRAFTS_DOWN_SQL).execute(db)
}
