import { sql, type Kysely } from 'kysely'

/**
 * YiDa setup drafts (issue #7066, 「填写过程中刷新后继续」): the unfinished inputs of the 宜搭表单配置 panel, kept on the
 * server so a refresh (F5) can return to the same form.
 *
 * One row = one admin's draft for one target form of one tenant: (tenant_id, owner_id, command_id), where command_id is
 * the slot's initialization command the panel works on. The inputs live only in payload_encrypted, an `enc:` envelope
 * bound to tenant_id, owner_id, command_id and version. The payload is a closed shape that has no credential key at all:
 * a saved application connection is referenced by its id, never by its material, and no token is ever stored.
 *
 * Lifecycle (the host runtime is the only writer): INSERT version 1 -> UPDATE version + 1 (each autosave) -> DELETE on
 * 丢弃草稿, after the slot is saved and enabled, or when the draft has aged out. A draft grants nothing: restoring it
 * re-runs the test, the field read and the preview; it never occupies a slot, attests, authorizes or writes to YiDa.
 * Default OFF behind INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED.
 *
 * No public function is created here (the authorization-operation fence pins every public function by digest).
 */

export const YIDA_SETUP_DRAFTS_DOWN_REFUSED_CODE = 'YIDA_SETUP_DRAFT_ROWS_PRESENT'

export const YIDA_SETUP_DRAFTS_UP_SQL = `
CREATE TABLE IF NOT EXISTS integration_yida_setup_drafts (
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 128),
  owner_id TEXT NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 128),
  command_id TEXT NOT NULL CHECK (command_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  payload_encrypted TEXT NOT NULL CHECK (length(payload_encrypted) BETWEEN 5 AND 1048576 AND payload_encrypted LIKE 'enc:%'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, owner_id, command_id)
);
CREATE INDEX IF NOT EXISTS idx_integration_yida_setup_drafts_updated
  ON integration_yida_setup_drafts (tenant_id, updated_at);
REVOKE ALL ON TABLE integration_yida_setup_drafts FROM PUBLIC;
`

export const YIDA_SETUP_DRAFTS_DOWN_SQL = `
DO $yida_setup_drafts_down$
BEGIN
  IF to_regclass('integration_yida_setup_drafts') IS NOT NULL
    AND EXISTS (SELECT 1 FROM integration_yida_setup_drafts) THEN
    RAISE EXCEPTION '${YIDA_SETUP_DRAFTS_DOWN_REFUSED_CODE}' USING ERRCODE = '55000';
  END IF;
END;
$yida_setup_drafts_down$;
DROP TABLE IF EXISTS integration_yida_setup_drafts;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_SETUP_DRAFTS_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_SETUP_DRAFTS_DOWN_SQL).execute(db)
}
